import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { replayTodoSnapshotFromBranch } from './bridge.ts';
import {
  createAnchorAutocompleteProvider,
  parseQuickNoteInput,
  registerAnchorCommands,
  type AnchorAutocompleteProviderLike,
} from './commands.ts';
import { openAnchorDashboard } from './dashboard.ts';
import { defaultDockController, updateAnchorStatusBar } from './dock.ts';
import { formatProgressBar, hasActiveUI } from './format.ts';
import { AnchorStore, renderColdStartAnchorsContext, sweepQuietNotes } from './store.ts';
import { registerAnchorTool } from './tool.ts';
import type { Anchor, TodoTaskItem } from './types.ts';

export * from './commands.ts';

function getSessionFileSafe(ctx?: ExtensionContext): string | undefined {
  try {
    return ctx?.sessionManager?.getSessionFile?.() || undefined;
  } catch {
    return undefined;
  }
}

function getSessionKey(ctx: ExtensionContext): string {
  try {
    return ctx.sessionManager?.getSessionId?.() || getSessionFileSafe(ctx) || ctx.cwd || 'default';
  } catch {
    return ctx.cwd || 'default';
  }
}

export default function initAnchorExtension(pi: ExtensionAPI, customStore?: AnchorStore): void {
  const store = customStore || new AnchorStore();
  const injectedSessions = new Set<string>();
  let autocompleteRegistered = false;

  const createStickyNoteFromUser = (title: string, ctx: ExtensionContext): Anchor => {
    const note = store.create({
      title,
      cwd: ctx.cwd,
      sessionFile: getSessionFileSafe(ctx),
    });
    updateAnchorStatusBar(ctx, store, defaultDockController);
    if (hasActiveUI(ctx)) {
      const bar = note.progress ? ` ${formatProgressBar(note.progress)}` : '';
      ctx.ui.notify(`⌖ Pinned #${note.id.replace(/^anc-/, '')}${bar}: "${note.title}"`, 'info');
    }
    return note;
  };

  pi.on('session_start', async (_event, ctx) => {
    injectedSessions.delete(getSessionKey(ctx));
    defaultDockController.resetGraceState();
    sweepQuietNotes(store);

    try {
      const branch = ctx.sessionManager?.getBranch?.();
      const tasks = replayTodoSnapshotFromBranch(branch);
      if (tasks) {
        store.syncFromTodoTool(tasks, { cwd: ctx.cwd, sessionFile: getSessionFileSafe(ctx) });
      }
    } catch {
      // Optional todo bridge fails softly
    }

    updateAnchorStatusBar(ctx, store, defaultDockController);
    if (!autocompleteRegistered && hasActiveUI(ctx) && typeof ctx.ui.addAutocompleteProvider === 'function') {
      autocompleteRegistered = true;
      ctx.ui.addAutocompleteProvider(
        current => createAnchorAutocompleteProvider(store, current as AnchorAutocompleteProviderLike) as never
      );
    }
  });

  pi.on('agent_start', async (_event, ctx) => {
    if (defaultDockController.foldCompletedStepsFromPreviousTurn()) {
      updateAnchorStatusBar(ctx, store, defaultDockController);
    }
  });

  if (typeof pi.registerShortcut === 'function') {
    try {
      pi.registerShortcut('alt+a', {
        description: 'Collapse or expand the Anchor belowEditor dock',
        handler: ctx => {
          defaultDockController.toggleCollapsed();
          updateAnchorStatusBar(ctx, store, defaultDockController);
        },
      });
    } catch {
      // Shortcut may collide cleanly if registered twice in test harnesses
    }
  }

  pi.on('input', async (event, ctx) => {
    if (event.source === 'extension') return { action: 'continue' as const };
    const quick = parseQuickNoteInput(event.text);
    if (!quick.isQuickNote) return { action: 'continue' as const };

    if (quick.openDashboard) {
      await openAnchorDashboard(ctx, store, defaultDockController);
      return { action: 'handled' as const };
    }
    if (quick.title) {
      createStickyNoteFromUser(quick.title, ctx);
      return { action: 'handled' as const };
    }
    return { action: 'continue' as const };
  });

  // Inject <sticky-notes> at most once per session via custom message (never touches systemPrompt / preserves Prompt Cache).
  pi.on('before_agent_start', async (_event, ctx) => {
    const sessionKey = getSessionKey(ctx);
    if (injectedSessions.has(sessionKey)) return undefined;
    injectedSessions.add(sessionKey);

    const contextStr = renderColdStartAnchorsContext(store, ctx.cwd);
    if (!contextStr) return undefined;
    return {
      message: {
        customType: 'anchor-notes',
        content: contextStr,
        display: false,
      },
    };
  });

  // Sync optional third-party `todo` tool snapshots without writing disk on any other tools.
  pi.on('tool_result', async (event, ctx) => {
    if (String(event.toolName || '').toLowerCase() !== 'todo') return;
    const rawTasks = (event.details as { tasks?: unknown } | undefined)?.tasks;
    if (!Array.isArray(rawTasks)) return;
    store.syncFromTodoTool(rawTasks as TodoTaskItem[], {
      cwd: ctx.cwd,
      sessionFile: getSessionFileSafe(ctx),
    });
    updateAnchorStatusBar(ctx, store, defaultDockController);
    if (!autocompleteRegistered && hasActiveUI(ctx) && typeof ctx.ui.addAutocompleteProvider === 'function') {
      autocompleteRegistered = true;
      ctx.ui.addAutocompleteProvider(
        current => createAnchorAutocompleteProvider(store, current as AnchorAutocompleteProviderLike) as never
      );
    }
  });

  registerAnchorTool(pi, store, getSessionFileSafe);
  registerAnchorCommands(pi, store, createStickyNoteFromUser);
}
