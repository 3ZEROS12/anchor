import fs from 'node:fs';
import path from 'node:path';
import { normalizePath } from './matcher.ts';
import { generateAnchorId } from './storage.ts';
import {
  type Anchor,
  type AnchorProgress,
  type AnchorStep,
  type AnchorStoreState,
  MS_PER_DAY,
  QUIET_AFTER_DAYS,
  type StepStatus,
  type TodoTaskItem,
} from './types.ts';

function isStepStatus(val: unknown): val is StepStatus {
  return val === 'pending' || val === 'in_progress' || val === 'completed' || val === 'deleted';
}

export function syncStepCounts(items: AnchorStep[]): { done: number; total: number } {
  const active = items.filter(s => s.status !== 'deleted');
  const done = active.filter(s => s.status === 'completed').length;
  return { done, total: active.length };
}

/**
 * Inspect session transcript branch (`ctx.sessionManager.getBranch()`) to recover
 * the latest `todo` tool snapshot if present.
 */
export function replayTodoSnapshotFromBranch(branch?: Iterable<unknown> | null): TodoTaskItem[] | null {
  if (!branch || typeof (branch as Iterable<unknown>)[Symbol.iterator] !== 'function') return null;

  let latestTasks: TodoTaskItem[] | null = null;
  for (const entry of branch) {
    const e = entry as {
      type?: string;
      message?: {
        role?: string;
        toolName?: string;
        details?: { tasks?: unknown };
      };
    };
    if (e?.type !== 'message') continue;
    const msg = e.message;
    if (msg?.role !== 'toolResult' || String(msg.toolName || '').toLowerCase() !== 'todo') continue;
    const rawTasks = msg.details?.tasks;
    if (!Array.isArray(rawTasks)) continue;

    latestTasks = rawTasks
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object' && typeof (t as { subject?: unknown }).subject === 'string'))
      .map((t, idx) => ({
        id: typeof t.id === 'number' ? t.id : idx + 1,
        subject: String(t.subject),
        status: isStepStatus(t.status) ? t.status : 'pending',
        ...(typeof t.activeForm === 'string' && t.activeForm.trim() ? { activeForm: t.activeForm.trim() } : {}),
      }));
  }

  return latestTasks;
}

export function convertTodoTasksToSteps(tasks: readonly TodoTaskItem[]): AnchorStep[] {
  return tasks
    .filter(t => t && typeof t.subject === 'string' && t.status !== 'deleted')
    .map((t, idx) => ({
      id: typeof t.id === 'number' ? t.id : idx + 1,
      subject: t.subject.trim(),
      status: t.status,
      ...(t.activeForm ? { activeForm: t.activeForm.trim() } : {}),
    }));
}

/**
 * Mirrors `todo` tool snapshots into `state` keyed strictly by `sessionFile` (or exact `cwd` if absent).
 */
export function applyTodoSyncToState(
  state: AnchorStoreState,
  archivePath: string,
  tasks: readonly TodoTaskItem[],
  ctx: { cwd?: string; sessionFile?: string; project?: string }
): { result: Anchor | null; dirty: boolean } {
  const activeItems = convertTodoTasksToSteps(tasks).filter(s => s.status !== 'deleted');
  const normSession = ctx.sessionFile ? normalizePath(ctx.sessionFile) : undefined;
  const normCwd = ctx.cwd ? normalizePath(ctx.cwd) : '';
  const now = Date.now();

  const existingIdx = state.anchors.findIndex(a => {
    if (a.source !== 'todo-sync') return false;
    if (normSession) return Boolean(a.sessionFile && normalizePath(a.sessionFile) === normSession);
    return Boolean(normCwd && a.cwd && normalizePath(a.cwd) === normCwd && !a.sessionFile);
  });

  if (activeItems.length === 0) {
    if (existingIdx !== -1) {
      state.anchors.splice(existingIdx, 1);
      return { result: null, dirty: true };
    }
    return { result: null, dirty: false };
  }

  const { done, total } = syncStepCounts(activeItems);
  const allDone = total > 0 && done >= total;
  const inProg = activeItems.find(s => s.status === 'in_progress') ?? activeItems.find(s => s.status === 'pending');

  if (existingIdx !== -1 && allDone) {
    const target = state.anchors[existingIdx];
    const settled: Anchor = {
      ...target,
      status: 'settled',
      updatedAt: now,
      progress: { done, total, steps: activeItems.map(s => s.subject), items: activeItems },
      evidence: { settledAt: now, settledBy: 'todo-complete', summary: `All ${total} todo steps completed` },
    };
    state.anchors.splice(existingIdx, 1);
    fs.appendFileSync(archivePath, JSON.stringify(settled) + '\n', 'utf-8');
    return { result: settled, dirty: true };
  }
  if (allDone) return { result: null, dirty: false };

  const title = inProg ? inProg.subject : activeItems[0].subject;
  const progress: AnchorProgress = { done, total, steps: activeItems.map(s => s.subject), items: activeItems };

  if (existingIdx !== -1) {
    const existing = state.anchors[existingIdx];
    const updated: Anchor = {
      ...existing,
      title,
      status: 'active',
      updatedAt: now,
      lastTouchedAt: now,
      ...(normSession ? { sessionFile: normSession } : {}),
      progress,
    };
    state.anchors[existingIdx] = updated;
    return { result: updated, dirty: true };
  }

  const created: Anchor = {
    id: generateAnchorId(state),
    title,
    status: 'active',
    source: 'todo-sync',
    project: ctx.project || (normCwd ? path.basename(normCwd) : 'session'),
    cwd: normCwd,
    createdAt: now,
    updatedAt: now,
    lastTouchedAt: now,
    files: [],
    tags: ['auto-todo'],
    ...(normSession ? { sessionFile: normSession } : {}),
    progress,
  };
  state.anchors.push(created);
  return { result: created, dirty: true };
}

export function sweepQuietNotes(
  store: {
    withLock: <T>(fn: () => T) => T;
    loadState: (force?: boolean) => AnchorStoreState;
    saveState: (state: AnchorStoreState) => void;
  },
  now: number = Date.now()
): number {
  const cutoff = now - QUIET_AFTER_DAYS * MS_PER_DAY;
  let swept = 0;
  store.withLock(() => {
    const state = store.loadState(true);
    let dirty = false;
    for (const a of state.anchors) {
      if (a.status === 'active' && a.lastTouchedAt < cutoff) {
        a.status = 'sleeping';
        a.updatedAt = now;
        swept++;
        dirty = true;
      }
    }
    state.lastSweepAt = now;
    if (dirty) store.saveState(state);
  });
  return swept;
}
