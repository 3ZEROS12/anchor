import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { AnchorStore } from '../src/store.ts';
import { getDisplayWidth, padToWidth, truncateToWidth } from '../src/format.ts';
import { AnchorDockController, renderDockLines, updateAnchorStatusBar } from '../src/dock.ts';
import { openAnchorDashboard } from '../src/dashboard.ts';
import initExtension, { createAnchorAutocompleteProvider, parseAnchorCommandInput, parseQuickNoteInput } from '../src/extension.ts';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-ext-test-'));
}

function createFakePi() {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const shortcuts = new Map<string, any>();

  const pi = {
    on: (name: string, fn: any) => handlers.set(name, fn),
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: (def: any) => tools.set(def.name, def),
    registerShortcut: (key: string, def: any) => shortcuts.set(key, def),
  } as unknown as ExtensionAPI;

  return { pi, handlers, commands, tools, shortcuts };
}

test('command surface & parser - registers single unambiguous /anchor command with completions and Tab provider', async () => {
  const dir = createTempDir();
  try {
    const store = new AnchorStore(dir);
    store.create({ title: 'Refactor cache invalidation', cwd: '/repo' });
    const { pi, commands } = createFakePi();
    initExtension(pi, store);

    assert.deepEqual([...commands.keys()].sort(), ['anchor']);

    const completions = commands.get('anchor').getArgumentCompletions('do');
    assert.deepEqual(
      completions.map((i: any) => i.value),
      ['done']
    );
    const idCompletions = commands.get('anchor').getArgumentCompletions('done ');
    assert.equal(idCompletions[0].label, '#1');

    const wrapped = createAnchorAutocompleteProvider(store, {
      getSuggestions: () => null,
      applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
    });
    const forced = await wrapped.getSuggestions(['/anchor done '], 0, 13, { signal: new AbortController().signal, force: true });
    assert.equal(forced?.items[0].value, 'done 1');

    // Natural English starting with "find" stays a note instead of hijacking into search
    assert.deepEqual(parseAnchorCommandInput('find why cache clears'), {
      mode: 'pin',
      title: 'find why cache clears',
    });
    assert.deepEqual(parseAnchorCommandInput('pin check release'), { mode: 'pin', title: 'check release' });
    assert.deepEqual(parseAnchorCommandInput('?'), { mode: 'help' });
    assert.deepEqual(parseAnchorCommandInput('search cache'), { mode: 'search', query: 'cache' });
    assert.deepEqual(parseAnchorCommandInput('done'), { mode: 'dashboard' });
    assert.deepEqual(parseAnchorCommandInput('done 1'), { mode: 'settle', targetId: '1' });
    assert.deepEqual(parseQuickNoteInput('pin: review timeout'), { isQuickNote: true, title: 'review timeout' });
    assert.deepEqual(parseQuickNoteInput('便签: '), { isQuickNote: true, openDashboard: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hooks - before_agent_start injects once per session without Turn-2 mutation, and normal tools do zero disk writes', async () => {
  const dir = createTempDir();
  try {
    const store = new AnchorStore(dir);
    store.create({ title: 'Audit storage locks in src/storage.ts', cwd: '/repo' });
    const { pi, handlers } = createFakePi();
    initExtension(pi, store);

    const ctx = {
      cwd: '/repo',
      hasUI: true,
      sessionManager: {
        getSessionId: () => 'sess-42',
        getSessionFile: () => '/sessions/s42.jsonl',
        getBranch: () => [],
      },
      ui: {
        setStatus: () => {},
        setWidget: () => {},
        notify: () => {},
      },
    } as unknown as ExtensionContext;

    await handlers.get('session_start')!({ type: 'session_start', reason: 'startup' }, ctx);

    // Turn 1 (including resumed sessions) injects <sticky-notes> via custom message without mutating systemPrompt
    const first = await handlers.get('before_agent_start')!({ systemPrompt: 'BASE' }, ctx);
    assert.equal(first.systemPrompt, undefined);
    assert.equal(first.message.customType, 'anchor-notes');
    assert.equal(first.message.display, false);
    assert.match(first.message.content, /<sticky-notes count="1">/);

    // Turn 2+ emits nothing so prompt cache prefix stays 100% intact
    const second = await handlers.get('before_agent_start')!({ systemPrompt: 'BASE' }, ctx);
    assert.equal(second, undefined);

    // Normal tools (read, edit, write, bash) do not mutate state.json or inject fake comments
    const beforeMtime = fs.statSync(store.statePath).mtimeMs;
    const readRes = await handlers.get('tool_result')!(
      { toolName: 'read', input: { path: 'src/storage.ts' }, content: [{ type: 'text', text: 'line1' }] },
      ctx
    );
    assert.equal(readRes, undefined);
    assert.equal(fs.statSync(store.statePath).mtimeMs, beforeMtime);

    // Global /done or /todo slash commands are never silently stolen in `input`
    const slashContinue = await handlers.get('input')!({ text: '/todo', source: 'user' }, ctx);
    assert.deepEqual(slashContinue, { action: 'continue' });

    const pinHandled = await handlers.get('input')!({ text: 'pin: write release notes', source: 'user' }, ctx);
    assert.deepEqual(pinHandled, { action: 'handled' });
    assert.equal(store.list().length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LLM tool - exposes concise actions without raw JSON dumps', async () => {
  const dir = createTempDir();
  try {
    const store = new AnchorStore(dir);
    const { pi, tools } = createFakePi();
    initExtension(pi, store);

    const anchorTool = tools.get('anchor');
    const ctx = {
      cwd: '/repo',
      hasUI: true,
      sessionManager: { getSessionFile: () => '/sessions/s1.jsonl' },
      ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
    } as unknown as ExtensionContext;

    const pinRes = await anchorTool.execute('c1', { action: 'pin', title: 'Setup OIDC: 1. Docs 2. Tag' }, undefined, undefined, ctx);
    assert.match(pinRes.content[0].text, /Pinned #1/);

    const listRes = await anchorTool.execute('c2', { action: 'list' }, undefined, undefined, ctx);
    assert.match(listRes.content[0].text, /#1 \[□□□□ 0\/2\] Setup OIDC/);
    assert.ok(!listRes.content[0].text.startsWith('{'));

    const checkRes = await anchorTool.execute('c3', { action: 'check', id: '1', step: 2 }, undefined, undefined, ctx);
    assert.match(checkRes.content[0].text, /1\/2/);

    const settleRes = await anchorTool.execute('c4', { action: 'settle', id: '1' }, undefined, undefined, ctx);
    assert.match(settleRes.content[0].text, /Torn off #1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Dock & TUI - pure renderDockLines, CJK widths, TUI widget factory vs RPC lines, and dashboard flows', async () => {
  const dir = createTempDir();
  try {
    const store = new AnchorStore(dir);
    const ctrl = new AnchorDockController();
    const n1 = store.create({
      title: 'Auth refactor: 1. Interface 2. Cookie',
      cwd: '/repo',
      sessionFile: '/sessions/old.jsonl',
    });
    store.checkStep(n1.id, 1);

    // Pure render stays identical across repeated calls and never mutates controller state
    const active = store.list({ status: 'active', cwd: '/repo' });
    const linesA = renderDockLines(active, { width: 80, cwd: '/repo', controller: ctrl });
    const linesB = renderDockLines(active, { width: 80, cwd: '/repo', controller: ctrl });
    assert.deepEqual(linesA, linesB);
    assert.ok(linesA.length >= 2);

    // Syncing + advancing turn folds completed step cleanly
    ctrl.syncCompletedGrace(active);
    assert.equal(ctrl.foldCompletedStepsFromPreviousTurn(), true);
    const afterFold = renderDockLines(active, { width: 80, cwd: '/repo', controller: ctrl });
    assert.ok(afterFold.some(l => l.includes('+1 done')));

    // Collapsed 1-line mode highlights incomplete step
    ctrl.setCollapsed(true);
    const collapsed = renderDockLines(active, { width: 80, cwd: '/repo', controller: ctrl });
    assert.equal(collapsed.length, 1);
    assert.match(collapsed[0], /▸ Cookie/);

    // TUI mode registers component factory; RPC mode sets string[]
    let registeredFactory: any;
    let statusVal: string | undefined;
    const tuiCtx = {
      cwd: '/repo',
      mode: 'tui',
      hasUI: true,
      ui: {
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
        setStatus: (_k: string, v: string | undefined) => { statusVal = v; },
        setWidget: (_k: string, w: any) => { registeredFactory = w; },
        custom: async (factory: any) => {
          let outcome: any;
          const comp = factory({ requestRender: () => {} }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, null, (v: any) => {
            outcome = v;
          });
          assert.ok(comp.render(80).some((l: string) => l.includes('Anchor Notes')));
          comp.handleInput('b'); // jump session on selected note
          return outcome;
        },
        notify: () => {},
      },
      switchSession: async (target: string) => { switchedTo = target; },
    } as unknown as ExtensionContext;

    let switchedTo = '';
    updateAnchorStatusBar(tuiCtx, store, ctrl);
    assert.equal(statusVal, '⌖ 1');
    assert.equal(typeof registeredFactory, 'function');

    await openAnchorDashboard(tuiCtx, store, ctrl);
    assert.equal(switchedTo, '/sessions/old.jsonl');

    // UAX #11 CJK display width safety
    assert.equal(getDisplayWidth('中文ab'), 6);
    assert.ok(getDisplayWidth(truncateToWidth('非常长的中文标题测试输出', 8)) <= 8);
    assert.equal(getDisplayWidth(padToWidth('测试', 6)), 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI - built bin/anchor.js runs list, pin, step, done, undo against dist/index.js cleanly', () => {
  const tempDir = createTempDir();
  try {
    const cliPath = path.resolve('bin/anchor.js');
    const env = { ...process.env, ANCHOR_DIR: tempDir };
    const help = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf-8', env });
    assert.match(help, /Digital sticky notes/);

    const pinned = execFileSync(process.execPath, [cliPath, 'Ship clean CLI [0/2]'], { encoding: 'utf-8', env });
    assert.match(pinned, /Pinned #1/);

    const stepped = execFileSync(process.execPath, [cliPath, 'step', '1'], { encoding: 'utf-8', env });
    assert.match(stepped, /1\/2/);

    const done = execFileSync(process.execPath, [cliPath, 'done', '1'], { encoding: 'utf-8', env });
    assert.match(done, /Torn off/);

    const undo = execFileSync(process.execPath, [cliPath, 'undo'], { encoding: 'utf-8', env });
    assert.match(undo, /Put back #1/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
