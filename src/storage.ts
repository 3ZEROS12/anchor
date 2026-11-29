import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizePath } from './matcher.ts';
import type {
  Anchor,
  AnchorEvidence,
  AnchorProgress,
  AnchorStatus,
  AnchorStep,
  AnchorStoreState,
  StepStatus,
} from './types.ts';

function isTestEnvironment(): boolean {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.env.NODE_ENV === 'test' ||
      process.env.VITEST
  );
}

export function getDefaultStorageDir(): string {
  const explicit = process.env.ANCHOR_DIR || process.env.PI_ANCHOR_DIR;
  if (explicit) return path.resolve(explicit);
  if (isTestEnvironment()) {
    return path.join(os.tmpdir(), 'pi-anchor-test-sandbox');
  }
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  return path.join(home, '.anchor');
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    return code === 'EPERM';
  }
}

function sleepBriefMs(ms: number): void {
  if (ms <= 0) return;
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    // Fallback if SharedArrayBuffer is unavailable in restricted contexts
  }
}

export function acquireSyncLock(lockPath: string, timeoutMs = 2000): (() => void) | null {
  const start = Date.now();
  const lockPayload = JSON.stringify({ pid: process.pid, createdAt: start });

  while (Date.now() - start < timeoutMs) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, lockPayload);
      fs.closeSync(fd);
      return () => {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Best-effort unlock
        }
      };
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === 'EEXIST') {
        try {
          const stat = fs.statSync(lockPath);
          let ownerDead = false;
          try {
            const raw = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { pid?: unknown };
            if (typeof raw?.pid === 'number' && !isProcessAlive(raw.pid)) {
              ownerDead = true;
            }
          } catch {
            // Unreadable/half-written lockfile older than grace threshold counts as stale
          }
          if (ownerDead || Date.now() - stat.mtimeMs > 5000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          // Lock vanished concurrently; retry immediately
        }
        sleepBriefMs(15);
      } else {
        throw err;
      }
    }
  }
  return null;
}

export function atomicRenameWithRetry(tempPath: string, targetPath: string): void {
  let lastError: unknown;
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(tempPath, targetPath);
      return;
    } catch (err: unknown) {
      lastError = err;
      sleepBriefMs(20);
    }
  }
  // Fallback for Windows locked targets: overwrite target in place and clean up temp.
  try {
    fs.copyFileSync(tempPath, targetPath);
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup
    }
    return;
  } catch {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error
    }
    throw lastError instanceof Error ? lastError : new Error('Failed atomic state save');
  }
}

export function normalizeStepStatus(value: unknown): StepStatus {
  if (value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'deleted') {
    return value;
  }
  return 'pending';
}

function normalizeAnchorStatus(value: unknown): AnchorStatus {
  if (value === 'active' || value === 'sleeping' || value === 'settled') return value;
  return 'active';
}

function normalizeAnchorSteps(rawItems: unknown): AnchorStep[] {
  if (!Array.isArray(rawItems)) return [];
  const items: AnchorStep[] = [];
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i] as Record<string, unknown> | null | undefined;
    if (!raw || typeof raw !== 'object') continue;
    const subject =
      typeof raw.subject === 'string'
        ? raw.subject.trim()
        : typeof raw.title === 'string'
          ? raw.title.trim()
          : '';
    if (!subject) continue;
    const id = typeof raw.id === 'number' && Number.isInteger(raw.id) && raw.id > 0 ? raw.id : items.length + 1;
    const item: AnchorStep = {
      id,
      subject,
      status: normalizeStepStatus(raw.status),
    };
    if (typeof raw.activeForm === 'string' && raw.activeForm.trim()) {
      item.activeForm = raw.activeForm.trim();
    }
    items.push(item);
  }
  return items;
}

function normalizeProgress(raw: unknown): AnchorProgress | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const items = normalizeAnchorSteps(obj.items);
  const steps = Array.isArray(obj.steps)
    ? obj.steps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map(s => s.trim())
    : undefined;
  const rawTotal = typeof obj.total === 'number' && Number.isFinite(obj.total) ? obj.total : items.length || steps?.length || 0;
  const total = Math.max(0, Math.round(rawTotal), items.length);
  if (total === 0 && items.length === 0 && (!steps || steps.length === 0)) return undefined;
  const rawDone = typeof obj.done === 'number' && Number.isFinite(obj.done) ? Math.round(obj.done) : 0;
  const done = Math.max(0, Math.min(total, rawDone));
  return {
    done,
    total,
    ...(steps && steps.length > 0 ? { steps } : {}),
    ...(items.length > 0 ? { items } : {}),
  };
}

export function normalizeAnchor(raw: unknown): Anchor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const title = typeof r.title === 'string' ? r.title.trim() : '';
  if (!id || !title) return null;

  const now = Date.now();
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now;
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt;
  const lastTouchedAt =
    typeof r.lastTouchedAt === 'number' && Number.isFinite(r.lastTouchedAt) ? r.lastTouchedAt : updatedAt;
  const cwd = typeof r.cwd === 'string' ? normalizePath(r.cwd) : '';
  const project =
    typeof r.project === 'string' && r.project.trim()
      ? r.project.trim()
      : cwd
        ? path.basename(cwd)
        : 'global';

  const anchor: Anchor = {
    id,
    title,
    status: normalizeAnchorStatus(r.status),
    project,
    cwd,
    createdAt,
    updatedAt,
    lastTouchedAt,
    files: Array.isArray(r.files)
      ? r.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).map(f => normalizePath(f))
      : [],
    tags: Array.isArray(r.tags)
      ? r.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map(t => t.trim())
      : [],
  };

  if (typeof r.description === 'string' && r.description.trim()) anchor.description = r.description.trim();
  if (r.source === 'manual' || r.source === 'todo-sync') anchor.source = r.source;
  if (typeof r.sessionFile === 'string' && r.sessionFile.trim()) anchor.sessionFile = normalizePath(r.sessionFile);

  const progress = normalizeProgress(r.progress);
  if (progress) anchor.progress = progress;

  if (r.evidence && typeof r.evidence === 'object' && !Array.isArray(r.evidence)) {
    const ev = r.evidence as Record<string, unknown>;
    const normalizedEv: AnchorEvidence = {};
    if (typeof ev.settledAt === 'number' && Number.isFinite(ev.settledAt)) normalizedEv.settledAt = ev.settledAt;
    if (ev.settledBy === 'manual' || ev.settledBy === 'todo-complete') normalizedEv.settledBy = ev.settledBy;
    if (typeof ev.summary === 'string' && ev.summary.trim()) normalizedEv.summary = ev.summary.trim();
    if (Object.keys(normalizedEv).length > 0) anchor.evidence = normalizedEv;
  }

  return anchor;
}

export function findAnchorIndex(anchors: Anchor[], idOrNum: string): number {
  const norm = idOrNum.trim().replace(/^#/, '').toLowerCase();
  if (!norm) return -1;
  return anchors.findIndex(a => {
    const lowId = a.id.toLowerCase();
    const numPart = lowId.replace(/^anc-/, '');
    const padded = numPart.padStart(2, '0');
    return lowId === norm || numPart === norm || padded === norm || numPart === norm.replace(/^0+/, '');
  });
}

export function generateAnchorId(state: AnchorStoreState): string {
  const maxExisting = state.anchors.reduce((max, a) => {
    const m = a.id.match(/^anc-(\d+)$/);
    return m ? Math.max(max, parseInt(m[1], 10)) : max;
  }, 0);
  const next = Math.max(state.nextId ?? 1, maxExisting + 1);
  state.nextId = next + 1;
  return `anc-${next}`;
}
