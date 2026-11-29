# PI-ANCHOR AGENTS FIRMWARE

## 1. Package Metadata & Paths
- **Package**: `pi-anchor` | **Entry**: `dist/extension.js` (`src/extension.ts`) | **CLI**: `bin/anchor.js` (`dist/index.js`)
- **SDK Surface**: Compiles cleanly against `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` (`>=1.7.0`).
- **Core Storage**: Exclusively `~/.anchor/` (`ANCHOR_DIR` / `PI_ANCHOR_DIR` override) holding `state.json`, `state.lock`, and `archive.jsonl`. Tests automatically isolate to `tmpdir()` under `NODE_TEST_CONTEXT` unless explicitly overridden.

## 2. Package Invariants
- **Zero Repo Pollution & Strict Workspace Scoping**: Never write task files inside project repositories; `list({ cwd })` isolates notes by `cwd` even when `files: []` (only explicit `!cwd && project === "global"` notes appear everywhere).
- **Prompt-Cache-Safe Cold Start**: Inject `<sticky-notes>` at most once per Pi session via `before_agent_start` `message` (`display: false`); never mutate `systemPrompt` and never inject per-tool disk writes or fake file comments.
- **Pure Reactive UI**: `renderDockLines()` is strictly side-effect-free; `updateAnchorStatusBar()` mounts a `belowEditor` component factory when `ctx.mode === "tui"` and `setStatus("anchor", "⌖ N")` (`undefined` when 0). `openAnchorDashboard()` uses `ctx.ui.custom()` with `ctx.ui.select()` fallback.
- **Cross-Project Contracts**: Preserve `~/.anchor/state.json` fields consumed by `toolflow` (`id`, `title`, `cwd`, `project`, `status`, `files`) and the `⌖` status glyph rendered by `pi-tui-status-beautifier`.

## 3. Verification Commands
- `npm run check` (`tsc --noEmit` + `tsup` build via `pretest` + `tsx --test`)
- `node ../../.scripts/fleet.mjs docs pi-anchor`
- `node ../../.scripts/fleet.mjs pack-check pi-anchor`
