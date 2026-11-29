import path from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { truncateToWidth as tuiTruncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { isAnchorTargetingWorkspace } from './matcher.ts';
import type { Anchor, AnchorProgress } from './types.ts';

export function hasActiveUI(ctx: ExtensionContext | null | undefined): ctx is ExtensionContext {
  if (!ctx) return false;
  try {
    return Boolean(ctx.hasUI && ctx.ui);
  } catch {
    return false;
  }
}

export function getDisplayWidth(text: string): number {
  return visibleWidth(text || '');
}

export function truncateToWidth(text: string, maxCols: number): string {
  if (maxCols <= 0 || !text) return '';
  return tuiTruncateToWidth(text, maxCols, '…');
}

export function padToWidth(text: string, cols: number): string {
  const truncated = truncateToWidth(text, cols);
  const w = visibleWidth(truncated);
  return w < cols ? truncated + ' '.repeat(cols - w) : truncated;
}

export function formatProgressBar(progress?: AnchorProgress): string {
  if (!progress || progress.total <= 0) return '';
  const slots = 4;
  const ratio = Math.min(1, Math.max(0, progress.done / progress.total));
  const filled = Math.round(ratio * slots);
  return `[${'■'.repeat(filled)}${'□'.repeat(Math.max(0, slots - filled))} ${progress.done}/${progress.total}]`;
}

/** Returns the next incomplete step subject (or undefined when all steps are done). */
export function getNextIncompleteStepLabel(progress?: AnchorProgress): string | undefined {
  if (!progress) return undefined;
  if (progress.items && progress.items.length > 0) {
    const active = progress.items.find(s => s.status === 'in_progress')
      ?? progress.items.find(s => s.status === 'pending');
    return active?.subject;
  }
  if (progress.steps && progress.steps.length > 0 && progress.done < progress.steps.length) {
    return progress.steps[progress.done];
  }
  return undefined;
}

export function formatRelativeAge(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function formatOrigin(a: Anchor): string {
  const proj = a.project || 'global';
  if (a.files.length > 0) {
    const base = path.basename(a.files[0]);
    const extra = a.files.length > 1 ? ` +${a.files.length - 1}` : '';
    return `${proj} · ${base}${extra}`;
  }
  return proj;
}

export function sortAnchorsForDisplay(anchors: Anchor[], cwd?: string): Anchor[] {
  return [...anchors].sort((a, b) => {
    const aActive = a.status === 'active' ? 1 : 0;
    const bActive = b.status === 'active' ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const aHere = cwd && isAnchorTargetingWorkspace(a, cwd) ? 1 : 0;
    const bHere = cwd && isAnchorTargetingWorkspace(b, cwd) ? 1 : 0;
    if (aHere !== bHere) return bHere - aHere;
    return b.lastTouchedAt - a.lastTouchedAt;
  });
}

export function renderColdStartAnchorsContext(
  store: { list: (filter?: { status?: 'active' | 'sleeping' | 'settled'; cwd?: string }) => Anchor[] },
  cwd?: string
): string {
  const active = store.list({ status: 'active', cwd });
  if (active.length === 0) return '';

  const lines = active.slice(0, 6).map(a => {
    const num = a.id.replace(/^anc-/, '');
    const prog = a.progress ? ` [${a.progress.done}/${a.progress.total}]` : '';
    const nextStep = getNextIncompleteStepLabel(a.progress);
    const stepStr = nextStep ? ` (next: ${nextStep})` : '';
    const filesStr = a.files.length > 0 ? ` (${a.files.join(', ')})` : '';
    return `#${num}${prog} ${a.title}${stepStr}${filesStr}`;
  });

  return `<sticky-notes count="${active.length}">\n${lines.join('\n')}\n</sticky-notes>`;
}
