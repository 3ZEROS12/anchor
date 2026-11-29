import type { ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Editor, Key, matchesKey, parseKey, wrapTextWithAnsi, type EditorTheme, type TUI } from '@earendil-works/pi-tui';
import { updateAnchorStatusBar, type AnchorDockController, defaultDockController } from './dock.ts';
import {
  formatOrigin,
  formatProgressBar,
  formatRelativeAge,
  hasActiveUI,
  sortAnchorsForDisplay,
} from './format.ts';
import type { AnchorStore } from './store.ts';
import type { Anchor } from './types.ts';

type DashboardOutcome = { kind: 'switch'; sessionFile: string } | undefined;

function isCustomUiContext(ctx: ExtensionContext): boolean {
  return Boolean((ctx as { mode?: string }).mode === 'tui' && typeof ctx.ui?.custom === 'function');
}

async function openSelectFallbackDashboard(
  ctx: ExtensionContext | ExtensionCommandContext,
  store: AnchorStore,
  controller: AnchorDockController
): Promise<void> {
  if (typeof ctx.ui.select !== 'function') return;
  const all = sortAnchorsForDisplay(
    store.list({ cwd: ctx.cwd, all: true }).filter(a => a.status === 'active' || a.status === 'sleeping'),
    ctx.cwd
  );
  if (all.length === 0) {
    ctx.ui.notify('No sticky notes. Pin one with `/anchor <note>` or `pin: <note>`.', 'info');
    return;
  }

  const labels = all.map(a => {
    const num = a.id.replace(/^anc-/, '').padStart(2, '0');
    const prog = a.progress ? ` ${formatProgressBar(a.progress)}` : '';
    const tag = a.status === 'sleeping' ? ' [quiet]' : '';
    const link = a.sessionFile ? ' ↪' : '';
    return `#${num}${prog}  ${a.title}  (${formatOrigin(a)} · ${formatRelativeAge(a.createdAt)}${tag}${link})`;
  });

  const picked = await ctx.ui.select(`⌖ Anchor Notes (${all.length})`, labels);
  if (!picked) return;
  const target = all[labels.indexOf(picked)];
  if (!target) return;

  const actions = [
    ...(target.status === 'sleeping' ? ['⚡ Wake Note'] : []),
    ...(target.progress ? ['➕ Step Progress (+1)'] : []),
    ...(target.sessionFile ? ['↪ Jump to Session (/anchor back)'] : []),
    '✓ Tear Off (Settle)',
    '← Cancel',
  ];
  const act = await ctx.ui.select(`#${target.id.replace(/^anc-/, '')}: ${target.title}`, actions);
  if (!act || act === '← Cancel') return;

  if (act.startsWith('⚡')) {
    store.update(target.id, { status: 'active', lastTouchedAt: Date.now() });
    updateAnchorStatusBar(ctx, store, controller);
    ctx.ui.notify(`Woke #${target.id.replace(/^anc-/, '')}: "${target.title}"`, 'info');
  } else if (act.startsWith('➕')) {
    const { anchor: updated } = store.step(target.id, 1);
    updateAnchorStatusBar(ctx, store, controller);
    ctx.ui.notify(`Stepped #${updated.id.replace(/^anc-/, '')} ${formatProgressBar(updated.progress)}`, 'info');
  } else if (act.startsWith('↪') && target.sessionFile) {
    if ('switchSession' in ctx && typeof ctx.switchSession === 'function') {
      await ctx.switchSession(target.sessionFile);
    }
  } else if (act.startsWith('✓')) {
    store.settle(target.id, { settledBy: 'manual' });
    updateAnchorStatusBar(ctx, store, controller);
    ctx.ui.notify(`Torn off: "${target.title}" (run \`/anchor undo\` to restore)`, 'info');
  }
}

export async function openAnchorDashboard(
  ctx: ExtensionContext | ExtensionCommandContext,
  store: AnchorStore,
  controller: AnchorDockController = defaultDockController
): Promise<void> {
  if (!hasActiveUI(ctx)) return;

  if (!isCustomUiContext(ctx)) {
    await openSelectFallbackDashboard(ctx, store, controller);
    return;
  }

  const sessionFile = (ctx as { sessionManager?: { getSessionFile?: () => string | undefined } }).sessionManager?.getSessionFile?.();

  const outcome = await ctx.ui.custom<DashboardOutcome>((tui, theme, _kb, done) => {
    let notes: Anchor[] = sortAnchorsForDisplay(
      store.list({ cwd: ctx.cwd, all: true }).filter(a => a.status === 'active' || a.status === 'sleeping'),
      ctx.cwd
    );
    let selected = 0;
    let adding = false;
    let flash = '';

    const reload = (notice = ''): void => {
      notes = sortAnchorsForDisplay(
        store.list({ cwd: ctx.cwd, all: true }).filter(a => a.status === 'active' || a.status === 'sleeping'),
        ctx.cwd
      );
      selected = Math.min(selected, Math.max(0, notes.length - 1));
      flash = notice;
      tui.requestRender();
    };

    const editorTheme: EditorTheme = {
      borderColor: s => theme.fg('accent', s),
      selectList: {
        selectedPrefix: s => theme.fg('accent', s),
        selectedText: s => theme.fg('accent', s),
        description: s => theme.fg('muted', s),
        scrollInfo: s => theme.fg('dim', s),
        noMatch: s => theme.fg('warning', s),
      },
    };
    const tuiShim = ((tui as { terminal?: unknown }).terminal
      ? tui
      : { ...tui, terminal: { rows: 24, columns: 80 }, requestRender: () => tui.requestRender() }) as unknown as TUI;
    const editor = new Editor(tuiShim, editorTheme);
    editor.focused = true;

    editor.onSubmit = val => {
      const text = val.trim();
      adding = false;
      editor.setText('');
      if (text) {
        const created = store.create({ title: text, cwd: ctx.cwd, sessionFile });
        updateAnchorStatusBar(ctx, store, controller);
        reload(`Pinned #${created.id.replace(/^anc-/, '')}`);
        return;
      }
      reload();
    };

    return {
      focused: true,
      invalidate: () => editor.invalidate(),
      render: (width: number): string[] => {
        const w = Math.max(24, width);
        const lines: string[] = [theme.fg('accent', '─'.repeat(w))];
        lines.push(...wrapTextWithAnsi(theme.fg('accent', theme.bold(` ⌖ Anchor Notes (${notes.length})`)), w));
        lines.push('');

        if (adding) {
          lines.push(...wrapTextWithAnsi(theme.fg('muted', ' New sticky note (supports [1/4] or 1. A 2. B):'), w));
          for (const row of editor.render(Math.max(12, w - 2))) lines.push(` ${row}`);
          lines.push('');
          lines.push(...wrapTextWithAnsi(theme.fg('dim', ' Enter save • Esc cancel'), w));
          lines.push(theme.fg('accent', '─'.repeat(w)));
          return lines;
        }

        if (notes.length === 0) {
          lines.push(...wrapTextWithAnsi(theme.fg('dim', ' No active sticky notes. Press `p` to pin one.'), w));
        } else {
          notes.slice(0, 12).forEach((a, idx) => {
            const isSel = idx === selected;
            const cursor = isSel ? theme.fg('accent', '> ') : '  ';
            const num = theme.fg('dim', `#${a.id.replace(/^anc-/, '').padStart(2, '0')}`);
            const prog = a.progress ? ` ${theme.fg('accent', formatProgressBar(a.progress))}` : '';
            const quiet = a.status === 'sleeping' ? theme.fg('dim', ' [quiet]') : '';
            const link = a.sessionFile ? theme.fg('accent', ' ↪') : '';
            const meta = theme.fg('muted', `(${formatOrigin(a)} · ${formatRelativeAge(a.createdAt)}${link})`);
            const title = isSel ? theme.bold(theme.fg('accent', a.title)) : theme.fg('text', a.title);
            lines.push(...wrapTextWithAnsi(` ${cursor}${num}${prog} ${title}${quiet} ${meta}`, w));
          });
        }

        if (flash) {
          lines.push('');
          lines.push(...wrapTextWithAnsi(theme.fg('success', ` ${flash}`), w));
        }

        lines.push('');
        lines.push(
          ...wrapTextWithAnsi(
            theme.fg('dim', ' ↑↓ select • d/Enter done • s step • w wake/sleep • b back • p pin • u undo • Esc close'),
            w
          )
        );
        lines.push(theme.fg('accent', '─'.repeat(w)));
        return lines;
      },
      handleInput: (data: string) => {
        if (adding) {
          if (matchesKey(data, Key.escape)) {
            adding = false;
            editor.setText('');
            tui.requestRender();
            return;
          }
          editor.handleInput(data);
          tui.requestRender();
          return;
        }

        const parsed = parseKey(data);
        const key = data.toLowerCase();
        const isUp = matchesKey(data, Key.up) || parsed === 'up' || key === 'k';
        const isDown = matchesKey(data, Key.down) || parsed === 'down' || key === 'j';
        const isEnter = matchesKey(data, Key.enter) || parsed === 'enter' || data === '\r' || data === '\n';
        const isEsc = matchesKey(data, Key.escape) || parsed === 'escape' || key === 'q';

        if (isEsc) {
          done(undefined);
          return;
        }
        if (key === 'p' || key === '+') {
          adding = true;
          flash = '';
          editor.setText('');
          tui.requestRender();
          return;
        }
        if (key === 'u') {
          try {
            const restored = store.undoSettle();
            updateAnchorStatusBar(ctx, store, controller);
            reload(`Restored #${restored.id.replace(/^anc-/, '')}`);
          } catch {
            reload('Archive empty');
          }
          return;
        }
        if (isUp && selected > 0) {
          selected--;
          tui.requestRender();
          return;
        }
        if (isDown && selected < notes.length - 1) {
          selected++;
          tui.requestRender();
          return;
        }

        const target = notes[selected];
        if (!target) return;

        if (isEnter || key === 'd') {
          store.settle(target.id, { settledBy: 'manual' });
          updateAnchorStatusBar(ctx, store, controller);
          reload(`Torn off: "${target.title}"`);
        } else if (key === 's') {
          store.step(target.id, 1);
          updateAnchorStatusBar(ctx, store, controller);
          reload();
        } else if (key === 'w') {
          store.update(target.id, {
            status: target.status === 'sleeping' ? 'active' : 'sleeping',
            lastTouchedAt: Date.now(),
          });
          updateAnchorStatusBar(ctx, store, controller);
          reload();
        } else if (key === 'b' && target.sessionFile) {
          done({ kind: 'switch', sessionFile: target.sessionFile });
        }
      },
    };
  });

  if (outcome?.kind === 'switch' && 'switchSession' in ctx && typeof ctx.switchSession === 'function') {
    await ctx.switchSession(outcome.sessionFile);
  }
}
