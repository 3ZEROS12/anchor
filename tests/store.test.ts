import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AnchorStore,
  acquireSyncLock,
  getDefaultStorageDir,
  isAnchorTargetingWorkspace,
  normalizeAnchor,
  renderColdStartAnchorsContext,
  sweepQuietNotes,
} from '../src/store.ts';
import { MS_PER_DAY } from '../src/types.ts';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-store-test-'));
}

test('AnchorStore - basic sticky note pin, path sniffing, settle, undo, and monotonic nextId', () => {
  const tempDir = createTempDir();
  try {
    const store = new AnchorStore(tempDir);
    assert.equal(store.list().length, 0);

    const n1 = store.create({
      title: 'Fix auth session bug in src/auth/login.ts',
      cwd: '/workspace/app',
    });

    assert.equal(n1.id, 'anc-1');
    assert.equal(n1.status, 'active');
    assert.equal(n1.project, 'app');
    assert.deepEqual(n1.files, ['src/auth/login.ts']);

    const reloaded = new AnchorStore(tempDir);
    assert.equal(reloaded.get('1')?.id, 'anc-1');
    assert.equal(reloaded.get('01')?.id, 'anc-1');
    assert.equal(reloaded.get('#anc-1')?.id, 'anc-1');

    store.settle('1', { settledBy: 'manual' });
    assert.equal(store.list().length, 0);

    const n2 = store.create({ title: 'Second note', cwd: '/workspace/app' });
    assert.equal(n2.id, 'anc-2');

    const restored = store.undoSettle();
    assert.equal(restored.id, 'anc-1');
    assert.equal(restored.status, 'active');
    assert.deepEqual(
      store.list({ all: true }).map(a => a.id),
      ['anc-2', 'anc-1']
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('workspace scoping - notes without files stay isolated to their cwd instead of leaking across repos', () => {
  const tempDir = createTempDir();
  try {
    const store = new AnchorStore(tempDir);
    const repoANote = store.create({ title: 'Refactor retry loop', cwd: '/workspace/repo-a' });
    const repoBNote = store.create({ title: 'Update readme badges', cwd: '/workspace/repo-b' });
    const globalNote = store.create({ title: 'Review Node 22 upgrade notes', project: 'global' });

    assert.deepEqual(repoANote.files, []);
    assert.deepEqual(repoBNote.files, []);
    assert.equal(globalNote.cwd, '');

    const inA = store.list({ status: 'active', cwd: '/workspace/repo-a' }).map(a => a.id);
    const inB = store.list({ status: 'active', cwd: '/workspace/repo-b' }).map(a => a.id);
    const inSubA = store.list({ status: 'active', cwd: '/workspace/repo-a/packages/core' }).map(a => a.id);

    assert.deepEqual(inA, [repoANote.id, globalNote.id]);
    assert.deepEqual(inB, [repoBNote.id, globalNote.id]);
    assert.deepEqual(inSubA, [repoANote.id, globalNote.id]);
    assert.equal(isAnchorTargetingWorkspace(repoANote, '/workspace/repo-b'), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('progress & checklist - step(), checkStep(), and cold-start hint advance in real incomplete step order', () => {
  const tempDir = createTempDir();
  try {
    const store = new AnchorStore(tempDir);
    const checklist = store.create({
      title: 'Auth refactor: 1. Extract interface 2. HttpOnly cookie 3. Integration tests',
      cwd: '/workspace/app',
    });
    assert.equal(checklist.progress?.total, 3);
    assert.equal(checklist.progress?.items?.length, 3);

    // Check step 2 out of order; next incomplete step must still be step 1 ("Extract interface")
    const afterCheck = store.checkStep(checklist.id, 2);
    assert.equal(afterCheck.progress?.done, 1);
    const hint = renderColdStartAnchorsContext(store, '/workspace/app');
    assert.match(hint, /next: Extract interface/);

    const ratio = store.create({ title: 'Sweep tests [1/4]', cwd: '/workspace/app' });
    assert.throws(() => store.checkStep(ratio.id, 2), /without checklist items.*\/anchor step 2/);

    const stepped = store.step(ratio.id, 2);
    assert.equal(stepped.anchor.progress?.done, 3);
    assert.equal(stepped.completed, false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('storage hardening - NODE_TEST_CONTEXT isolation, corrupt recovery, lock reclaim, cache refresh & archive undo', () => {
  const tempDir = createTempDir();
  const prevAnchorDir = process.env.ANCHOR_DIR;
  delete process.env.ANCHOR_DIR;
  try {
    assert.notEqual(
      getDefaultStorageDir(),
      path.join(os.homedir(), '.anchor'),
      'test runs without ANCHOR_DIR must never target live ~/.anchor'
    );

    const store = new AnchorStore(tempDir);
    fs.writeFileSync(store.statePath, '{ broken json !!!', 'utf-8');
    const recovered = store.loadState();
    assert.equal(recovered.anchors.length, 0);
    assert.ok(fs.readdirSync(tempDir).some(f => f.startsWith('state.corrupt.')));

    const lockPath = path.join(tempDir, 'state.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 10_000 }), 'utf-8');
    const release = acquireSyncLock(lockPath, 500);
    assert.ok(release);
    release();
    assert.ok(!fs.existsSync(lockPath));

    // Cache invalidates cleanly when another AnchorStore instance (e.g. CLI) mutates state.json
    const created = store.create({ title: 'Created by session', cwd: '/workspace/app' });
    const cliStore = new AnchorStore(tempDir);
    cliStore.settle(created.id, { settledBy: 'manual' });
    assert.equal(store.list().length, 0);

    // archive.jsonl preserves unparsable lines during undoSettle
    const rawArchive = fs.readFileSync(store.archivePath, 'utf-8');
    fs.writeFileSync(store.archivePath, `${rawArchive.trimEnd()}\n{"torn":\n`, 'utf-8');
    const undone = store.undoSettle();
    assert.equal(undone.id, created.id);
    assert.match(fs.readFileSync(store.archivePath, 'utf-8'), /\{"torn":/);
  } finally {
    if (prevAnchorDir !== undefined) process.env.ANCHOR_DIR = prevAnchorDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('schema resilience & sweepQuietNotes - tolerates legacy fields and sleeps untouched notes after 7 days', () => {
  const tempDir = createTempDir();
  try {
    const store = new AnchorStore(tempDir);
    const oldNote = store.create({ title: 'Old backlog note', cwd: '/workspace/app' });
    store.update(oldNote.id, { lastTouchedAt: Date.now() - 8 * MS_PER_DAY });

    const swept = sweepQuietNotes(store);
    assert.equal(swept, 1);
    assert.equal(store.get(oldNote.id)?.status, 'sleeping');
    assert.equal(renderColdStartAnchorsContext(store, '/workspace/app'), '');

    const coerced = normalizeAnchor({
      id: 'anc-7',
      title: 'Legacy item',
      priority: 'p0',
      verifyCommand: 'npm test',
      progress: { done: 9, total: 2 },
    });
    assert.equal(coerced?.progress?.done, 2);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('todo-sync isolation & search - parallel sessions in same repo keep independent todo mirrors', () => {
  const tempDir = createTempDir();
  try {
    const store = new AnchorStore(tempDir);
    const a1 = store.syncFromTodoTool(
      [{ id: 1, subject: 'Fix parser', status: 'in_progress' }],
      { cwd: '/workspace/app', sessionFile: '/sessions/s1.jsonl' }
    );
    const a2 = store.syncFromTodoTool(
      [{ id: 1, subject: 'Update styles', status: 'in_progress' }],
      { cwd: '/workspace/app', sessionFile: '/sessions/s2.jsonl' }
    );

    assert.ok(a1 && a2 && a1.id !== a2.id);
    assert.equal(store.get(a1.id)?.title, 'Fix parser');
    assert.equal(store.get(a2.id)?.title, 'Update styles');

    const settled = store.syncFromTodoTool(
      [{ id: 1, subject: 'Fix parser', status: 'completed' }],
      { cwd: '/workspace/app', sessionFile: '/sessions/s1.jsonl' }
    );
    assert.equal(settled?.status, 'settled');
    assert.equal(store.get(a2.id)?.status, 'active');

    assert.equal(store.search('Update styles').length, 1);
    assert.equal(store.search('Fix parser', { includeArchive: true }).length, 1);
    assert.equal(store.search('Fix parser', { includeArchive: false }).length, 0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('toolflow handshake - state.json preserves the JSON schema consumed externally', () => {
  const tempDir = createTempDir();
  try {
    const store = new AnchorStore(tempDir);
    store.create({
      title: 'Harden auth middleware',
      cwd: '/workspace/repo-x',
      files: ['src/auth.ts'],
      progress: { done: 0, total: 2, steps: ['Audit middleware', 'Add tests'] },
    });

    const raw = JSON.parse(fs.readFileSync(store.statePath, 'utf-8')) as {
      version: number;
      anchors: Array<{ id: string; title: string; cwd?: string; status: string; files: string[]; progress?: { steps?: string[] } }>;
    };
    assert.equal(raw.version, 1);
    assert.equal(raw.anchors.length, 1);
    assert.equal(raw.anchors[0].status, 'active');
    assert.equal(raw.anchors[0].title, 'Harden auth middleware');
    assert.deepEqual(raw.anchors[0].files, ['src/auth.ts']);
    assert.deepEqual(raw.anchors[0].progress?.steps, ['Audit middleware', 'Add tests']);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
