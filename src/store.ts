import fs from 'node:fs';
import path from 'node:path';
import { applyTodoSyncToState, syncStepCounts } from './bridge.ts';
import {
  acquireSyncLock,
  atomicRenameWithRetry,
  findAnchorIndex,
  generateAnchorId,
  getDefaultStorageDir,
  normalizeAnchor,
} from './storage.ts';
import {
  extractPathsFromText,
  extractProgressFromText,
  isAnchorTargetingWorkspace,
  normalizePath,
} from './matcher.ts';
import {
  type Anchor,
  type AnchorProgress,
  type AnchorStatus,
  type AnchorStoreState,
  type TodoTaskItem,
} from './types.ts';

export { normalizeAnchor, acquireSyncLock, atomicRenameWithRetry, getDefaultStorageDir } from './storage.ts';
export { sweepQuietNotes } from './bridge.ts';
export { renderColdStartAnchorsContext } from './format.ts';
export * from './matcher.ts';

export class AnchorStore {
  public readonly storageDir: string;
  public readonly statePath: string;
  public readonly lockPath: string;
  public readonly archivePath: string;
  private cachedRead: { mtimeMs: number; size: number; state: AnchorStoreState } | null = null;

  constructor(storageDir?: string) {
    this.storageDir = storageDir ? path.resolve(storageDir) : getDefaultStorageDir();
    this.statePath = path.join(this.storageDir, 'state.json');
    this.lockPath = path.join(this.storageDir, 'state.lock');
    this.archivePath = path.join(this.storageDir, 'archive.jsonl');
  }

  private ensureDirs(): void {
    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true });
    }
  }

  public withLock<T>(fn: () => T): T {
    this.ensureDirs();
    const release = acquireSyncLock(this.lockPath);
    if (!release) throw new Error('AnchorStore: Unable to acquire state.lock within timeout');
    try {
      return fn();
    } finally {
      release();
    }
  }

  private readStateUncached(): AnchorStoreState {
    if (!fs.existsSync(this.statePath)) {
      return { version: 1, anchors: [], lastSweepAt: Date.now(), nextId: 1 };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf-8')) as Partial<AnchorStoreState> | null;
      if (!parsed || !Array.isArray(parsed.anchors)) {
        return { version: 1, anchors: [], lastSweepAt: Date.now(), nextId: 1 };
      }
      const anchors = parsed.anchors
        .map(raw => normalizeAnchor(raw))
        .filter((a): a is Anchor => a !== null);
      return {
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        anchors,
        lastSweepAt: typeof parsed.lastSweepAt === 'number' ? parsed.lastSweepAt : Date.now(),
        nextId: typeof parsed.nextId === 'number' ? parsed.nextId : undefined,
      };
    } catch {
      try {
        fs.copyFileSync(this.statePath, path.join(this.storageDir, `state.corrupt.${Date.now()}.json`));
      } catch {
        // Ignore backup failure
      }
      return { version: 1, anchors: [], lastSweepAt: Date.now(), nextId: 1 };
    }
  }

  public loadState(bypassCache = false): AnchorStoreState {
    this.ensureDirs();
    if (!fs.existsSync(this.statePath)) {
      this.cachedRead = null;
      return { version: 1, anchors: [], lastSweepAt: Date.now(), nextId: 1 };
    }
    if (!bypassCache && this.cachedRead) {
      try {
        const stat = fs.statSync(this.statePath);
        if (stat.mtimeMs === this.cachedRead.mtimeMs && stat.size === this.cachedRead.size) {
          return this.cachedRead.state;
        }
      } catch {
        // Fall through to fresh read
      }
    }
    const state = this.readStateUncached();
    try {
      const stat = fs.statSync(this.statePath);
      this.cachedRead = { mtimeMs: stat.mtimeMs, size: stat.size, state };
    } catch {
      this.cachedRead = null;
    }
    return state;
  }

  public saveState(state: AnchorStoreState): void {
    this.ensureDirs();
    const tempPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(state, null, 2), 'utf-8');
    atomicRenameWithRetry(tempPath, this.statePath);
    try {
      const stat = fs.statSync(this.statePath);
      this.cachedRead = { mtimeMs: stat.mtimeMs, size: stat.size, state };
    } catch {
      this.cachedRead = null;
    }
  }

  public create(input: {
    title: string;
    description?: string;
    source?: 'manual' | 'todo-sync';
    cwd?: string;
    project?: string;
    files?: string[];
    tags?: string[];
    sessionFile?: string;
    progress?: AnchorProgress;
  }): Anchor {
    return this.withLock(() => {
      const state = this.loadState(true);
      const now = Date.now();
      const id = generateAnchorId(state);

      const { cleanTitle, progress: parsedProgress } = extractProgressFromText(input.title);
      const explicitFiles = (input.files || []).map(f => normalizePath(f)).filter(Boolean);
      const inferredFiles =
        explicitFiles.length > 0
          ? explicitFiles
          : extractPathsFromText(`${cleanTitle} ${input.description || ''}`);

      let cwd = input.cwd ? normalizePath(input.cwd) : '';
      if (input.project && (/^[a-zA-Z]:[\\/]/.test(input.project.trim()) || input.project.trim().startsWith('/'))) {
        cwd = normalizePath(input.project.trim());
      } else if (!cwd && inferredFiles.length > 0 && (/^[a-zA-Z]:\//.test(inferredFiles[0]) || inferredFiles[0].startsWith('/'))) {
        const firstDir = path.dirname(inferredFiles[0]);
        if (firstDir && firstDir !== '.') cwd = normalizePath(firstDir);
      }

      const projectName = input.project?.trim() || (cwd ? path.basename(cwd) : 'global');
      const anchor: Anchor = {
        id,
        title: cleanTitle,
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        status: 'active',
        ...(input.source ? { source: input.source } : {}),
        project: projectName,
        cwd,
        createdAt: now,
        updatedAt: now,
        lastTouchedAt: now,
        files: inferredFiles,
        tags: (input.tags || []).map(t => t.trim()).filter(Boolean),
        ...(input.sessionFile ? { sessionFile: normalizePath(input.sessionFile) } : {}),
        ...(input.progress || parsedProgress ? { progress: input.progress || parsedProgress } : {}),
      };

      state.anchors.push(anchor);
      this.saveState(state);
      return anchor;
    });
  }

  public get(id: string): Anchor | undefined {
    const state = this.loadState();
    const idx = findAnchorIndex(state.anchors, id);
    return idx === -1 ? undefined : state.anchors[idx];
  }

  public list(filter?: { status?: AnchorStatus; cwd?: string; all?: boolean }): Anchor[] {
    const state = this.loadState();
    const targetCwd = filter?.cwd ? normalizePath(filter.cwd) : null;
    return state.anchors.filter(a => {
      if (filter?.status && a.status !== filter.status) return false;
      if (!filter?.all && targetCwd && !isAnchorTargetingWorkspace(a, targetCwd)) return false;
      return true;
    });
  }

  public update(id: string, patch: Partial<Omit<Anchor, 'id' | 'createdAt'>>): Anchor {
    return this.withLock(() => {
      const state = this.loadState(true);
      const idx = findAnchorIndex(state.anchors, id);
      if (idx === -1) throw new Error(`Note not found: ${id}`);
      const updated: Anchor = { ...state.anchors[idx], ...patch, updatedAt: Date.now() };
      if (patch.files) updated.files = patch.files.map(f => normalizePath(f)).filter(Boolean);
      state.anchors[idx] = updated;
      this.saveState(state);
      return updated;
    });
  }

  public step(id: string, delta = 1, explicitTotal?: number): { anchor: Anchor; completed: boolean } {
    return this.withLock(() => {
      const state = this.loadState(true);
      const idx = findAnchorIndex(state.anchors, id);
      if (idx === -1) throw new Error(`Note not found: ${id}`);
      const a = state.anchors[idx];
      const now = Date.now();
      const prev = a.progress || { done: 0, total: explicitTotal || 1 };
      const total = explicitTotal ?? prev.total;
      const nextDone = Math.max(0, Math.min(total, prev.done + delta));

      const nextProgress: AnchorProgress = { ...prev, done: nextDone, total };
      if (nextProgress.items && nextProgress.items.length > 0) {
        let remaining = nextDone;
        nextProgress.items = nextProgress.items.map(item => {
          if (item.status === 'deleted') return item;
          if (remaining > 0) {
            remaining--;
            return { ...item, status: 'completed' };
          }
          return { ...item, status: 'pending' };
        });
      }

      a.progress = nextProgress;
      a.updatedAt = now;
      a.lastTouchedAt = now;
      a.status = 'active';
      this.saveState(state);
      return { anchor: a, completed: total > 0 && nextDone >= total };
    });
  }

  public checkStep(id: string, stepNumber: number): Anchor {
    return this.withLock(() => {
      const state = this.loadState(true);
      const idx = findAnchorIndex(state.anchors, id);
      if (idx === -1) throw new Error(`Note not found: ${id}`);
      const a = state.anchors[idx];
      const items = a.progress?.items;

      if (!items || items.length === 0) {
        if (a.progress && a.progress.total > 0) {
          throw new Error(
            `Note "${a.title}" tracks [${a.progress.done}/${a.progress.total}] without checklist items; use \`/anchor step ${a.id.replace(/^anc-/, '')}\` instead.`
          );
        }
        throw new Error(`Note "${a.title}" has no checklist items to check.`);
      }

      const item = items.find(s => s.id === stepNumber);
      if (!item) throw new Error(`Step ${stepNumber} not found on "${a.title}".`);

      item.status = item.status === 'completed' ? 'pending' : 'completed';
      const { done, total } = syncStepCounts(items);
      a.progress = { ...a.progress!, done, total, items };
      a.updatedAt = Date.now();
      a.lastTouchedAt = a.updatedAt;
      a.status = 'active';
      this.saveState(state);
      return a;
    });
  }

  public settle(id: string, evidence?: { settledBy?: 'manual' | 'todo-complete'; summary?: string }): Anchor {
    return this.withLock(() => {
      const state = this.loadState(true);
      const idx = findAnchorIndex(state.anchors, id);
      if (idx === -1) throw new Error(`Note not found: ${id}`);

      const target = state.anchors[idx];
      const now = Date.now();
      const settled: Anchor = {
        ...target,
        status: 'settled',
        updatedAt: now,
        evidence: {
          settledAt: now,
          settledBy: evidence?.settledBy || 'manual',
          ...(evidence?.summary ? { summary: evidence.summary } : {}),
        },
      };
      state.anchors.splice(idx, 1);
      fs.appendFileSync(this.archivePath, JSON.stringify(settled) + '\n', 'utf-8');
      this.saveState(state);
      return settled;
    });
  }

  public listArchive(limit = 20): Anchor[] {
    if (!fs.existsSync(this.archivePath)) return [];
    const lines = fs.readFileSync(this.archivePath, 'utf-8').split(/\r?\n/).filter(Boolean);
    const entries: Anchor[] = [];
    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
      try {
        const parsed = normalizeAnchor(JSON.parse(lines[i]));
        if (parsed) entries.push(parsed);
      } catch {
        // Skip corrupted archive line
      }
    }
    return entries;
  }

  public search(query: string, options?: { includeArchive?: boolean; limit?: number }): Anchor[] {
    const q = (query || '').trim().toLowerCase();
    const includeArchive = options?.includeArchive ?? true;
    const limit = options?.limit ?? 30;
    const active = this.loadState().anchors;
    const all = includeArchive ? [...active, ...this.listArchive(100)] : active;
    if (!q) return all.slice(0, limit);

    return all
      .filter(a => {
        const haystack = [
          a.id,
          a.title,
          a.description || '',
          a.project,
          ...a.files,
          ...a.tags,
          ...(a.progress?.steps || []),
          ...(a.progress?.items?.map(s => s.subject) || []),
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      })
      .slice(0, limit);
  }

  public undoSettle(): Anchor {
    return this.withLock(() => {
      if (!fs.existsSync(this.archivePath)) throw new Error('Archive is empty');
      const rawLines = fs.readFileSync(this.archivePath, 'utf-8').split(/\r?\n/).filter(Boolean);
      let removeIdx = -1;
      let restoredRaw: Anchor | null = null;
      for (let i = rawLines.length - 1; i >= 0; i--) {
        try {
          const parsed = normalizeAnchor(JSON.parse(rawLines[i]));
          if (parsed) {
            removeIdx = i;
            restoredRaw = parsed;
            break;
          }
        } catch {
          // Keep unparsable archive entries untouched
        }
      }
      if (removeIdx === -1 || !restoredRaw) throw new Error('Archive is empty');

      const remaining = [...rawLines.slice(0, removeIdx), ...rawLines.slice(removeIdx + 1)];
      fs.writeFileSync(this.archivePath, remaining.length > 0 ? remaining.join('\n') + '\n' : '', 'utf-8');

      const state = this.loadState(true);
      const now = Date.now();
      const restored: Anchor = { ...restoredRaw, status: 'active', updatedAt: now, lastTouchedAt: now };
      delete restored.evidence;
      if (!state.anchors.some(a => a.id === restored.id)) state.anchors.push(restored);
      this.saveState(state);
      return restored;
    });
  }

  public syncFromTodoTool(
    tasks: readonly TodoTaskItem[],
    ctx: { cwd?: string; sessionFile?: string; project?: string }
  ): Anchor | null {
    return this.withLock(() => {
      const state = this.loadState(true);
      const { result, dirty } = applyTodoSyncToState(state, this.archivePath, tasks, ctx);
      if (dirty) this.saveState(state);
      return result;
    });
  }
}
