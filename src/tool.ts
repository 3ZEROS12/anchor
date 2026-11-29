import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import { Type, type Static } from '@sinclair/typebox';
import { resolveAnchorTarget } from './commands.ts';
import { defaultDockController, updateAnchorStatusBar } from './dock.ts';
import { formatProgressBar } from './format.ts';
import { AnchorStore } from './store.ts';
import type { Anchor } from './types.ts';

const AnchorToolParams = Type.Object({
  action: Type.Union([
    Type.Literal('pin'),
    Type.Literal('list'),
    Type.Literal('step'),
    Type.Literal('check'),
    Type.Literal('settle'),
    Type.Literal('search'),
    Type.Literal('history'),
  ]),
  title: Type.Optional(Type.String({ description: 'Sticky note text (supports [1/4] or 1. A 2. B progress steps)' })),
  description: Type.Optional(Type.String({ description: 'Optional extra context' })),
  project: Type.Optional(Type.String({ description: 'Optional project label or "global"' })),
  files: Type.Optional(Type.Array(Type.String(), { description: 'Optional related file paths' })),
  id: Type.Optional(Type.String({ description: 'Note ID, e.g. anc-1 or 1' })),
  step: Type.Optional(Type.Number({ description: '1-based checklist step index (for action "check")' })),
  query: Type.Optional(Type.String({ description: 'Query text (for action "search")' })),
});

type AnchorParams = Static<typeof AnchorToolParams>;

function formatCompactNoteList(notes: Anchor[], header: string): string {
  if (notes.length === 0) return `${header}: (none)`;
  const rows = notes.map(a => {
    const num = a.id.replace(/^anc-/, '');
    const prog = a.progress ? ` ${formatProgressBar(a.progress)}` : '';
    const files = a.files.length > 0 ? ` [${a.files.join(', ')}]` : '';
    const quiet = a.status !== 'active' ? ` (${a.status})` : '';
    return `#${num}${prog} ${a.title}${files}${quiet} — ${a.project}`;
  });
  return `${header} (${notes.length}):\n${rows.join('\n')}`;
}

export function registerAnchorTool(
  pi: ExtensionAPI,
  store: AnchorStore,
  getSessionFileSafe: (ctx?: ExtensionContext) => string | undefined
): void {
  pi.registerTool({
    name: 'anchor',
    label: 'Anchor (Sticky Note)',
    description:
      'Pin, list, search, history, step, check, or tear off cross-session sticky notes stored in ~/.anchor/. Use when the user wants a note kept across sessions without touching git files.',
    promptSnippet: 'Pin or tear off cross-session sticky notes stored outside git',
    promptGuidelines: [
      'Use `anchor` when the user asks to remember something for later or across Pi sessions.',
      'When an active sticky note task is completed, call `anchor` with action "settle" to tear it off.',
    ],
    parameters: AnchorToolParams,
    renderCall(args, theme) {
      const action = args.action || 'list';
      let line = theme.fg('toolTitle', theme.bold('⌖ anchor ')) + theme.fg('accent', action);
      if (action === 'pin' && args.title) line += ` "${args.title}"`;
      else if (action === 'search' && (args.query || args.title)) line += ` "${args.query || args.title}"`;
      else if (args.id) line += ` ${theme.fg('dim', `#${String(args.id).replace(/^anc-/, '')}`)}`;
      return { render: (w: number) => [truncateToWidth(line, w, '…')], invalidate: () => {} };
    },
    renderResult(result, _opts, theme) {
      const firstBlock = result.content?.[0];
      const rawText = firstBlock && firstBlock.type === 'text' ? firstBlock.text : '';
      const firstLine = (rawText || (result.isError ? 'Failed' : 'OK')).split('\n')[0];
      const color = result.isError ? 'error' : 'success';
      const icon = result.isError ? '✗' : '✔';
      return {
        render: (w: number) => [truncateToWidth(theme.fg(color, `${icon} ${firstLine}`), w, '…')],
        invalidate: () => {},
      };
    },
    async execute(_toolCallId, params: AnchorParams, _signal, _onUpdate, ctx) {
      if (!ctx) return { content: [{ type: 'text', text: 'Error: context required' }], isError: true, details: {} };

      if (params.action === 'pin') {
        if (!params.title?.trim()) {
          return { content: [{ type: 'text', text: 'Error: title is required for pin' }], isError: true, details: {} };
        }
        const anc = store.create({
          title: params.title,
          description: params.description,
          project: params.project,
          cwd: ctx.cwd,
          files: params.files,
          sessionFile: getSessionFileSafe(ctx),
        });
        updateAnchorStatusBar(ctx, store, defaultDockController);
        const text = `Pinned #${anc.id.replace(/^anc-/, '')}: "${anc.title}"`;
        return { content: [{ type: 'text', text }], details: { id: anc.id } };
      }

      if (params.action === 'list') {
        const notes = store
          .list({ cwd: ctx.cwd, all: true })
          .filter(a => a.status === 'active' || a.status === 'sleeping');
        return { content: [{ type: 'text', text: formatCompactNoteList(notes, 'Sticky notes') }], details: { count: notes.length } };
      }

      if (params.action === 'search') {
        const hits = store.search(params.query || params.title || '');
        return { content: [{ type: 'text', text: formatCompactNoteList(hits, 'Matches') }], details: { count: hits.length } };
      }

      if (params.action === 'history') {
        const archived = store.listArchive(15);
        return { content: [{ type: 'text', text: formatCompactNoteList(archived, 'Settled history') }], details: { count: archived.length } };
      }

      const targetId = params.id ? resolveAnchorTarget(store, params.id, ctx.cwd) || params.id : '';
      if (!targetId) {
        return { content: [{ type: 'text', text: `Error: id is required for ${params.action}` }], isError: true, details: {} };
      }

      try {
        if (params.action === 'step') {
          const { anchor: updated } = store.step(targetId, 1);
          updateAnchorStatusBar(ctx, store, defaultDockController);
          return {
            content: [{ type: 'text', text: `Stepped #${updated.id.replace(/^anc-/, '')} ${formatProgressBar(updated.progress)}` }],
            details: { id: updated.id },
          };
        }
        if (params.action === 'check') {
          const stepNum = typeof params.step === 'number' ? params.step : 1;
          const updated = store.checkStep(targetId, stepNum);
          updateAnchorStatusBar(ctx, store, defaultDockController);
          return {
            content: [{ type: 'text', text: `Checked step ${stepNum} on #${updated.id.replace(/^anc-/, '')} ${formatProgressBar(updated.progress)}` }],
            details: { id: updated.id },
          };
        }
        const settled = store.settle(targetId, { settledBy: 'manual' });
        updateAnchorStatusBar(ctx, store, defaultDockController);
        return {
          content: [{ type: 'text', text: `Torn off #${settled.id.replace(/^anc-/, '')}: "${settled.title}"` }],
          details: { id: settled.id },
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
          details: {},
        };
      }
    },
  });
}
