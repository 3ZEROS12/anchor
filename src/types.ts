/**
 * Anchor Domain Contracts (`~/.anchor/state.json`)
 * Preserves the `~/.anchor/state.json` schema consumed by `toolflow` (`id`, `title`, `cwd`, `project`, `status`, `files`).
 */

export type AnchorStatus = 'active' | 'sleeping' | 'settled';
export type StepStatus = 'pending' | 'in_progress' | 'completed' | 'deleted';

export interface AnchorStep {
  /** 1-based step id within the anchor */
  id: number;
  /** Step label */
  subject: string;
  /** Lifecycle status */
  status: StepStatus;
  /** Optional in-progress detail carried from synced todo tasks */
  activeForm?: string;
}

export interface AnchorProgress {
  /** Completed steps or units */
  done: number;
  /** Total steps or units */
  total: number;
  /** Flat step labels */
  steps?: string[];
  /** Structured checklist items */
  items?: AnchorStep[];
}

export interface AnchorEvidence {
  settledAt?: number;
  settledBy?: 'manual' | 'todo-complete';
  summary?: string;
}

export interface TodoTaskItem {
  id: number;
  subject: string;
  status: StepStatus;
  activeForm?: string;
}

export interface Anchor {
  /** Monotonic identifier, e.g. 'anc-1' */
  id: string;
  /** Primary sticky note title */
  title: string;
  /** Optional extra note text */
  description?: string;
  /** Lifecycle state ('sleeping' = >7d quiet mode) */
  status: AnchorStatus;
  /** Origin source */
  source?: 'manual' | 'todo-sync';
  /** Short workspace display label or 'global' */
  project: string;
  /** Workspace path where the note applies ('' only for explicitly global notes) */
  cwd: string;
  createdAt: number;
  updatedAt: number;
  lastTouchedAt: number;
  /** Optional associated file paths or globs */
  files: string[];
  tags: string[];
  /** Linked Pi session transcript (.jsonl) for `/anchor back` */
  sessionFile?: string;
  /** Optional progress bar and checklist items */
  progress?: AnchorProgress;
  /** Settlement metadata recorded when archived */
  evidence?: AnchorEvidence;
}

export interface AnchorStoreState {
  version: number;
  anchors: Anchor[];
  lastSweepAt: number;
  nextId?: number;
}

export interface DockStepLayout {
  visible: AnchorStep[];
  hiddenCompleted: number;
  truncatedTail: number;
}

/** 7 days without updates moves a note into sleeping mode. */
export const QUIET_AFTER_DAYS = 7;
export const MS_PER_DAY = 86_400_000;
