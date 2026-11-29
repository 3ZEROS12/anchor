import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AutocompleteItem } from '@earendil-works/pi-tui';
import { openAnchorDashboard } from './dashboard.ts';
import { defaultDockController, updateAnchorStatusBar } from './dock.ts';
import { formatProgressBar, formatRelativeAge, hasActiveUI, sortAnchorsForDisplay } from './format.ts';
import { AnchorStore } from './store.ts';
import type { Anchor } from './types.ts';

export type ParsedAnchorCommand =
  | { mode: 'dashboard' }
  | { mode: 'help' }
  | { mode: 'history' }
  | { mode: 'undo' }
  | { mode: 'fold' }
  | { mode: 'search'; query: string }
  | { mode: 'settle'; targetId: string }
  | { mode: 'step'; targetId: string; delta: number }
  | { mode: 'check'; stepId: number; targetId?: string }
  | { mode: 'jump'; targetId?: string }
  | { mode: 'pin'; title: string };

const SUBCOMMAND_HELP: Array<{ name: string; desc: string }> = [
  { name: 'list', desc: 'Open interactive Anchor board' },
  { name: 'pin', desc: 'Pin a new sticky note (/anchor pin <note>)' },
  { name: 'done', desc: 'Tear off / settle a completed note (done <id>)' },
  { name: 'step', desc: 'Advance progress bar (step <id> [delta])' },
  { name: 'check', desc: 'Toggle checklist step (check [id] <step>)' },
  { name: 'back', desc: 'Jump to the session linked to a note (back [id])' },
  { name: 'search', desc: 'Search active, sleeping, and archived notes' },
  { name: 'history', desc: 'View recently settled notes' },
  { name: 'undo', desc: 'Restore the most recently settled note' },
  { name: 'fold', desc: 'Toggle Tree Dock vs 1-line compact strip' },
  { name: 'help', desc: 'Show Anchor command usage' },
];

export function resolveAnchorTarget(store: AnchorStore, idInput: string, cwd?: string): string | undefined {
  const clean = (idInput || '').trim().replace(/^#/, '');
  if (!clean) return undefined;
  const direct = store.get(clean);
  if (direct) return direct.id;

  const active = sortAnchorsForDisplay(
    store.list({ cwd, all: true }).filter(a => a.status === 'active' || a.status === 'sleeping'),
    cwd
  );
  if (/^\d+$/.test(clean)) {
    const idx = parseInt(clean, 10) - 1;
    if (idx >= 0 && idx < active.length) return active[idx].id;
  }
  return undefined;
}

export function parseQuickNoteInput(text: string): { isQuickNote: boolean; title?: string; openDashboard?: boolean } {
  const trimmed = (text || '').trim();
  const match = trimmed.match(/^(?:pin|note|便签|备忘)[:：]\s*(.*)$/i);
  if (!match) return { isQuickNote: false };
  const body = match[1].trim();
  return body ? { isQuickNote: true, title: body } : { isQuickNote: true, openDashboard: true };
}

export function parseAnchorCommandInput(rawArgs?: string): ParsedAnchorCommand {
  const trimmed = (rawArgs || '').trim();
  if (!trimmed) return { mode: 'dashboard' };

  const tokens = trimmed.split(/\s+/);
  const cmd = tokens[0].toLowerCase();

  if (cmd === 'list' || cmd === 'ls') return { mode: 'dashboard' };
  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || cmd === '?') return { mode: 'help' };
  if (cmd === 'pin') {
    const body = tokens.slice(1).join(' ').trim();
    return body ? { mode: 'pin', title: body } : { mode: 'dashboard' };
  }
  if (cmd === 'history' || cmd === 'archive' || cmd === 'archived') return { mode: 'history' };
  if (cmd === 'undo') return { mode: 'undo' };
  if (cmd === 'fold' || cmd === 'compact' || cmd === 'toggle' || cmd === 'expand') return { mode: 'fold' };
  if (cmd === 'search') return { mode: 'search', query: tokens.slice(1).join(' ').trim() };
  if (cmd === 'back' || cmd === 'jump' || cmd === 'resume') return { mode: 'jump', targetId: tokens[1] };

  if (cmd === 'done' || cmd === 'rm' || cmd === 'close' || cmd === 'settle') {
    return tokens[1] ? { mode: 'settle', targetId: tokens[1] } : { mode: 'dashboard' };
  }

  if (cmd === 'step' || cmd === '+') {
    if (!tokens[1]) return { mode: 'dashboard' };
    const parsedDelta = tokens[2] ? parseInt(tokens[2], 10) : 1;
    return { mode: 'step', targetId: tokens[1], delta: Number.isNaN(parsedDelta) ? 1 : parsedDelta };
  }

  if (cmd === 'check' || cmd === 'mark') {
    if (!tokens[1]) return { mode: 'dashboard' };
    if (tokens.length >= 3 && /^\d+$/.test(tokens[2].replace(/^#/, ''))) {
      return { mode: 'check', targetId: tokens[1], stepId: parseInt(tokens[2].replace(/^#/, ''), 10) };
    }
    const stepVal = parseInt(tokens[1].replace(/^#/, ''), 10);
    return !Number.isNaN(stepVal) ? { mode: 'check', stepId: stepVal } : { mode: 'dashboard' };
  }

  if (tokens.length === 1 && /^#?\d+$/.test(cmd)) {
    return { mode: 'settle', targetId: cmd };
  }

  return { mode: 'pin', title: trimmed };
}

function getTargetCompletions(store: AnchorStore, query: string): AutocompleteItem[] {
  const notes = sortAnchorsForDisplay(
    store.list({ all: true }).filter(a => a.status === 'active' || a.status === 'sleeping')
  );
  return notes
    .map(a => {
      const num = a.id.replace(/^anc-/, '');
      return { value: num, label: `#${num}`, description: a.title };
    })
    .filter(item => item.value.startsWith(query.replace(/^#/, '')) || item.label.startsWith(query));
}

function notifyError(ctx: ExtensionContext, err: unknown): void {
  if (!hasActiveUI(ctx)) return;
  ctx.ui.notify(err instanceof Error ? err.message : String(err), 'warning');
}

function runDone(ctx: ExtensionContext, store: AnchorStore, targetId: string): void {
  try {
    const id = resolveAnchorTarget(store, targetId, ctx.cwd) || targetId;
    const settled = store.settle(id, { settledBy: 'manual' });
    updateAnchorStatusBar(ctx, store, defaultDockController);
    if (hasActiveUI(ctx)) {
      ctx.ui.notify(`⌖ Torn off #${settled.id.replace(/^anc-/, '')}: "${settled.title}"`, 'info');
    }
  } catch (err) {
    notifyError(ctx, err);
  }
}

function runStep(ctx: ExtensionContext, store: AnchorStore, targetId: string, delta: number): void {
  try {
    const id = resolveAnchorTarget(store, targetId, ctx.cwd) || targetId;
    const { anchor: updated, completed } = store.step(id, delta);
    updateAnchorStatusBar(ctx, store, defaultDockController);
    if (hasActiveUI(ctx)) {
      const bar = formatProgressBar(updated.progress);
      ctx.ui.notify(
        `⌖ #${updated.id.replace(/^anc-/, '')} ${bar}: "${updated.title}"${completed ? ' (ready for `/anchor done`)' : ''}`,
        'info'
      );
    }
  } catch (err) {
    notifyError(ctx, err);
  }
}

function runCheck(ctx: ExtensionContext, store: AnchorStore, stepId: number, explicitTarget?: string): void {
  try {
    const active = sortAnchorsForDisplay(store.list({ status: 'active', cwd: ctx.cwd }), ctx.cwd);
    const id = explicitTarget ? resolveAnchorTarget(store, explicitTarget, ctx.cwd) || explicitTarget : active[0]?.id;
    if (!id) {
      if (hasActiveUI(ctx)) ctx.ui.notify('No active note in this workspace.', 'info');
      return;
    }
    const updated = store.checkStep(id, stepId);
    updateAnchorStatusBar(ctx, store, defaultDockController);
    if (hasActiveUI(ctx)) {
      ctx.ui.notify(`⌖ Checked step ${stepId} ${formatProgressBar(updated.progress)}: "${updated.title}"`, 'info');
    }
  } catch (err) {
    notifyError(ctx, err);
  }
}

async function runBack(ctx: ExtensionContext | ExtensionCommandContext, store: AnchorStore, targetId?: string): Promise<void> {
  const candidates = sortAnchorsForDisplay(
    store.list({ cwd: ctx.cwd, all: true }).filter(a => Boolean(a.sessionFile)),
    ctx.cwd
  );
  if (candidates.length === 0) {
    if (hasActiveUI(ctx)) ctx.ui.notify('No notes with linked session bookmarks.', 'info');
    return;
  }
  const resolvedId = targetId ? resolveAnchorTarget(store, targetId, ctx.cwd) || targetId : candidates[0].id;
  const target = candidates.find(a => a.id === resolvedId) || candidates[0];
  if (!target.sessionFile) {
    if (hasActiveUI(ctx)) ctx.ui.notify(`Note "${target.title}" has no linked session.`, 'info');
    return;
  }
  if ('switchSession' in ctx && typeof ctx.switchSession === 'function') {
    await ctx.switchSession(target.sessionFile);
  } else if (hasActiveUI(ctx)) {
    ctx.ui.notify(`Session file: ${target.sessionFile}`, 'info');
  }
}

export interface AnchorAutocompleteProviderLike {
  triggerCharacters?: string[];
  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean }
  ): Promise<{ items: AutocompleteItem[]; prefix: string } | null> | { items: AutocompleteItem[]; prefix: string } | null;
  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string
  ): { lines: string[]; cursorLine: number; cursorCol: number };
  shouldTriggerFileCompletion?(lines: string[], cursorLine: number, cursorCol: number): boolean;
}

export function getAnchorCompletions(store: AnchorStore, prefix: string): AutocompleteItem[] | null {
  const parts = prefix.trimStart().split(/\s+/);
  const trailingSpace = /\s$/.test(prefix);
  if (parts.length <= 1 && !trailingSpace) {
    const q = (parts[0] || '').toLowerCase();
    const list = SUBCOMMAND_HELP.map(s => ({ value: s.name, label: s.name, description: s.desc })).filter(i =>
      i.label.startsWith(q)
    );
    return list.length > 0 ? list : null;
  }
  const first = parts[0]?.toLowerCase() || '';
  if (first === 'done' || first === 'step' || first === 'back' || first === 'check') {
    const q = trailingSpace ? '' : parts[1] || '';
    const items = getTargetCompletions(store, q).map(item => ({
      ...item,
      value: `${first} ${item.value}`,
    }));
    return items.length > 0 ? items : null;
  }
  return null;
}

export function createAnchorAutocompleteProvider(
  store: AnchorStore,
  current: AnchorAutocompleteProviderLike
): AnchorAutocompleteProviderLike {
  return {
    ...(current.triggerCharacters ? { triggerCharacters: current.triggerCharacters } : {}),
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      if (cursorLine === 0 && options.force) {
        const commandText = (lines[cursorLine] ?? '').slice(0, cursorCol).trimStart();
        if (commandText.startsWith('/anchor ')) {
          const argPrefix = commandText.slice('/anchor '.length);
          const items = getAnchorCompletions(store, argPrefix);
          if (items && items.length > 0) return { items, prefix: argPrefix };
        }
      }
      return current.getSuggestions(lines, cursorLine, cursorCol, options);
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },
    ...(current.shouldTriggerFileCompletion
      ? { shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) => current.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol) }
      : {}),
  };
}

export function registerAnchorCommands(
  pi: ExtensionAPI,
  store: AnchorStore,
  createStickyNoteFromUser: (title: string, ctx: ExtensionContext) => Anchor
): void {
  pi.registerCommand('anchor', {
    description: 'Cross-session sticky notes & bookmarks (/anchor for board, Tab for args, or ask agent via anchor)',
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => getAnchorCompletions(store, prefix),
    handler: async (args, ctx) => {
      const parsed = parseAnchorCommandInput(args);
      if (parsed.mode === 'dashboard') return openAnchorDashboard(ctx, store);
      if (parsed.mode === 'help') {
        if (hasActiveUI(ctx)) {
          ctx.ui.notify(
            [
              'Anchor Commands:',
              '  /anchor                 - Open interactive sticky-note board (Alt+A folds dock)',
              '  /anchor pin <note>      - Pin a note (/anchor <note>, or `pin: <note>` at 0ms)',
              '  /anchor back [id]       - Resume the Pi session linked to a note',
              '  /anchor step <id> [n]   - Advance progress bar ([1/4])',
              '  /anchor check [id] <k>  - Toggle checklist item k (1. A 2. B)',
              '  /anchor done <id>       - Tear off (archive) completed note',
              '  /anchor search [query]  - Search active, sleeping, and archived notes',
              '  /anchor history | undo  - Inspect archive or restore last settled note',
              '  /anchor fold (Alt+A)    - Toggle Tree Dock vs 1-line strip',
              '  Tip: ask the agent in chat anytime via the `anchor` tool.',
            ].join('\n'),
            'info'
          );
        }
        return;
      }
      if (parsed.mode === 'fold') {
        const collapsed = defaultDockController.toggleCollapsed();
        updateAnchorStatusBar(ctx, store, defaultDockController);
        if (hasActiveUI(ctx)) ctx.ui.notify(collapsed ? 'Dock collapsed to 1-line strip.' : 'Dock expanded.', 'info');
        return;
      }
      if (parsed.mode === 'undo') {
        try {
          const restored = store.undoSettle();
          updateAnchorStatusBar(ctx, store, defaultDockController);
          if (hasActiveUI(ctx)) ctx.ui.notify(`⌖ Restored #${restored.id.replace(/^anc-/, '')}: "${restored.title}"`, 'info');
        } catch (err) {
          notifyError(ctx, err);
        }
        return;
      }
      if (parsed.mode === 'history') {
        const archive = store.listArchive(10);
        const lines = archive.map(
          a => `  ✓ #${a.id.replace(/^anc-/, '')} ${a.title} (${formatRelativeAge(a.evidence?.settledAt || a.updatedAt)})`
        );
        if (hasActiveUI(ctx)) {
          ctx.ui.notify(lines.length > 0 ? `⌖ Settled Notes:\n${lines.join('\n')}` : 'Archive is empty.', 'info');
        }
        return;
      }
      if (parsed.mode === 'search') {
        let query = parsed.query;
        if (!query && hasActiveUI(ctx) && typeof ctx.ui.input === 'function') {
          query = ((await ctx.ui.input('Anchor: search notes', 'e.g. cache, auth')) || '').trim();
          if (!query) return;
        }
        const hits = store.search(query);
        const lines = hits.map(a => `  #${a.id.replace(/^anc-/, '')} [${a.status}] ${a.title}`);
        if (hasActiveUI(ctx)) {
          ctx.ui.notify(lines.length > 0 ? `⌖ Matches (${hits.length}):\n${lines.join('\n')}` : 'No matching notes.', 'info');
        }
        return;
      }
      if (parsed.mode === 'settle') return runDone(ctx, store, parsed.targetId);
      if (parsed.mode === 'step') return runStep(ctx, store, parsed.targetId, parsed.delta);
      if (parsed.mode === 'check') return runCheck(ctx, store, parsed.stepId, parsed.targetId);
      if (parsed.mode === 'jump') return runBack(ctx, store, parsed.targetId);
      if (parsed.mode === 'pin') {
        createStickyNoteFromUser(parsed.title, ctx);
      }
    },
  });
}
