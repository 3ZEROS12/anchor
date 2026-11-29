import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import {
  formatOrigin,
  formatProgressBar,
  formatRelativeAge,
  getNextIncompleteStepLabel,
  hasActiveUI,
  sortAnchorsForDisplay,
  truncateToWidth,
} from './format.ts';
import type { AnchorStore } from './store.ts';
import type { Anchor, AnchorStep, StepStatus } from './types.ts';

type DockFg = (color: 'accent' | 'dim' | 'muted' | 'text' | 'warning' | 'success' | 'error', text: string) => string;

function applyStrikethrough(text: string, theme?: Partial<Theme> | null): string {
  if (theme && typeof theme.strikethrough === 'function') return theme.strikethrough(text);
  return `\x1b[9m${text}\x1b[29m`;
}

function stepGlyph(status: StepStatus, fg: DockFg): string {
  if (status === 'completed') return fg('success', '✓');
  if (status === 'in_progress') return fg('warning', '◐');
  if (status === 'deleted') return fg('error', '✗');
  return fg('dim', '○');
}

function formatStepRow(step: AnchorStep, fg: DockFg, theme?: Partial<Theme> | null): string {
  const glyph = stepGlyph(step.status, fg);
  const subjectColor =
    step.status === 'in_progress'
      ? 'accent'
      : step.status === 'completed' || step.status === 'deleted'
        ? 'muted'
        : 'text';
  let subject = fg(subjectColor, step.subject);
  if (step.status === 'completed' || step.status === 'deleted') {
    subject = applyStrikethrough(subject, theme);
  }
  const activeHint = step.status === 'in_progress' && step.activeForm ? ` ${fg('muted', `(${step.activeForm})`)}` : '';
  return `${glyph} ${fg('dim', `${step.id}.`)} ${subject}${activeHint}`;
}

export class AnchorDockController {
  private collapsed = false;
  private pendingHideByAnchor = new Map<string, Set<number>>();
  private hiddenByAnchor = new Map<string, Set<number>>();

  public isCollapsed(): boolean {
    return this.collapsed;
  }

  public setCollapsed(val: boolean): void {
    this.collapsed = val;
  }

  public toggleCollapsed(): boolean {
    this.collapsed = !this.collapsed;
    return this.collapsed;
  }

  public resetGraceState(): void {
    this.pendingHideByAnchor.clear();
    this.hiddenByAnchor.clear();
  }

  /** Records completed steps cleanly outside `render()` so completed rows fade after 1 turn. */
  public syncCompletedGrace(anchors: Anchor[]): void {
    for (const a of anchors) {
      const items = a.progress?.items;
      if (!items || items.length === 0) continue;
      let pending = this.pendingHideByAnchor.get(a.id);
      if (!pending) {
        pending = new Set();
        this.pendingHideByAnchor.set(a.id, pending);
      }
      const hidden = this.hiddenByAnchor.get(a.id) ?? new Set<number>();
      for (const s of items) {
        if (s.status === 'completed' && !hidden.has(s.id)) pending.add(s.id);
        else if (s.status !== 'completed') {
          pending.delete(s.id);
          hidden.delete(s.id);
        }
      }
      this.hiddenByAnchor.set(a.id, hidden);
    }
  }

  public foldCompletedStepsFromPreviousTurn(): boolean {
    let changed = false;
    for (const [anchorId, pending] of this.pendingHideByAnchor.entries()) {
      if (pending.size === 0) continue;
      let hidden = this.hiddenByAnchor.get(anchorId);
      if (!hidden) {
        hidden = new Set();
        this.hiddenByAnchor.set(anchorId, hidden);
      }
      for (const id of pending) {
        if (!hidden.has(id)) {
          hidden.add(id);
          changed = true;
        }
      }
      pending.clear();
    }
    return changed;
  }

  public getHiddenStepIds(anchorId: string): ReadonlySet<number> {
    return this.hiddenByAnchor.get(anchorId) ?? new Set();
  }
}

export const defaultDockController = new AnchorDockController();

/** Pure, side-effect-free dock line renderer safe inside Pi TUI repaints. */
export function renderDockLines(
  anchors: Anchor[],
  options: {
    width?: number;
    cwd?: string;
    theme?: Partial<Theme> | null;
    controller?: AnchorDockController;
  } = {}
): string[] {
  if (anchors.length === 0) return [];
  const maxWidth = Math.max(20, (options.width ?? 100) - 2);
  const ctrl = options.controller ?? defaultDockController;
  const fg: DockFg = (color, text) =>
    options.theme && typeof options.theme.fg === 'function' ? options.theme.fg(color, text) : text;

  const sorted = sortAnchorsForDisplay(anchors, options.cwd);
  const top = sorted[0];
  const num = top.id.replace(/^anc-/, '');
  const bar = top.progress ? `${fg('accent', formatProgressBar(top.progress))} ` : '';
  const origin = `${formatOrigin(top)}${top.sessionFile ? ' ↪' : ''}`;
  const others = sorted.slice(1);
  const extraTail = others.length > 0 ? fg('dim', ` (+${others.length})`) : '';

  if (ctrl.isCollapsed()) {
    const nextLabel = getNextIncompleteStepLabel(top.progress);
    const focusStr = nextLabel ? ` ${fg('accent', `▸ ${nextLabel}`)}` : '';
    const rawLine = `${fg('accent', '⌖')} ${fg('dim', `#${num}`)} ${bar}${fg('text', top.title)}${focusStr} ${fg('dim', `(${origin})`)}${extraTail}`;
    return [truncateToWidth(rawLine, maxWidth)];
  }

  const lines: string[] = [];
  const foldHint = top.progress?.items?.length ? `  ${fg('dim', '[Alt+A]')}` : '';
  const header = `${fg('accent', '⌖')} ${fg('dim', `#${num}`)} ${bar}${fg('text', top.title)} ${fg('dim', `(${origin})`)}${foldHint}`;
  lines.push(truncateToWidth(header, maxWidth));

  const items = top.progress?.items;
  if (items && items.length > 0) {
    const hiddenIds = ctrl.getHiddenStepIds(top.id);
    const visible = items.filter(s => s.status !== 'deleted' && !hiddenIds.has(s.id)).slice(0, 6);
    const hiddenCompleted = items.filter(s => s.status === 'completed' && hiddenIds.has(s.id)).length;
    const rows = visible.map(s => formatStepRow(s, fg, options.theme));
    if (hiddenCompleted > 0) rows.push(fg('dim', `+${hiddenCompleted} done`));
    if (others.length > 0) {
      const next = others[0];
      rows.push(fg('dim', `#${next.id.replace(/^anc-/, '')} ${next.title} (${formatRelativeAge(next.createdAt)})`));
    }
    rows.forEach((row, idx) => {
      const branch = idx === rows.length - 1 ? '└─ ' : '├─ ';
      lines.push(truncateToWidth(`${fg('dim', branch)}${row}`, maxWidth));
    });
  } else if (others.length > 0) {
    const secondary = others
      .slice(0, 2)
      .map(a => `#${a.id.replace(/^anc-/, '')} ${a.title}${a.status === 'sleeping' ? ' (quiet)' : ''}`)
      .join('  ·  ');
    lines.push(truncateToWidth(fg('dim', `  ${secondary}`), maxWidth));
  }

  return lines;
}

export function updateAnchorStatusBar(
  ctx: ExtensionContext,
  store: AnchorStore,
  controller: AnchorDockController = defaultDockController
): void {
  if (!hasActiveUI(ctx)) return;
  try {
    const active = store.list({ status: 'active', cwd: ctx.cwd });
    ctx.ui.setStatus('anchor', active.length > 0 ? `⌖ ${active.length}` : undefined);

    controller.syncCompletedGrace(active);
    if (typeof ctx.ui.setWidget !== 'function') return;

    if (active.length === 0) {
      ctx.ui.setWidget('anchor-dock', undefined, { placement: 'belowEditor' });
      return;
    }

    if ((ctx as { mode?: string }).mode === 'tui') {
      const cwd = ctx.cwd;
      ctx.ui.setWidget(
        'anchor-dock',
        (_tui, theme) => ({
          render: (width: number) => renderDockLines(active, { width, cwd, theme, controller }),
          invalidate: () => {},
        }),
        { placement: 'belowEditor' }
      );
      return;
    }

    ctx.ui.setWidget(
      'anchor-dock',
      renderDockLines(active, { width: 100, cwd: ctx.cwd, theme: ctx.ui.theme, controller }),
      { placement: 'belowEditor' }
    );
  } catch {
    // Graceful no-op when UI context is stale
  }
}
