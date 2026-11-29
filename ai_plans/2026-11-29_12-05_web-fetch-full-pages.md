# web_fetch keeps whole pages; the inline budget follows the context window

**Status:** done on `feat/web-fetch-full-pages`
**Related plans:** `2026-11-29_11-45_web-fetch-crawl4ai-reader.md`
**Touched:** `src/services/web/WebFetchService.ts`, `packages/types/src/web-tools.ts`, `packages/types/src/artifact-spill.ts`,
`packages/types/src/settings-defaults.ts`, `packages/types/src/vscode-extension-host/state.ts`,
`src/core/assistant-message/presentAssistantMessage.ts`, `src/core/task/Task.ts`, `src/core/tools/ReadArtifactTool.ts`,
`src/core/prompts/tools/native-tools/read_artifact.ts`, `src/core/webview/ProviderStateBuilder.ts`,
`webview-ui/src/components/settings/schema.ts`, `webview-ui/src/context/extensionStateReducer.ts`, their specs and snapshots

## Symptom

`web_fetch` of `https://nodejs.org/api/fs.html` through crawl4ai returned 50 KB of a 434 KB page with a
"[Truncated: ...]" notice. The rest of the page was gone: no artifact held it, so the model could not read it.

## What was happening

- `WebFetchService` cut the markdown to `webFetchMaxBytes` (default 50 KB, max 512 KB) with `truncateToBytes`
  before the result reached the tool-result spill policy (`src/core/artifacts/spillPolicy.ts`).
- The spill policy already saves any result above `maxInlineToolResultBytes` as an artifact, leaves a head/tail
  preview, and `read_artifact` serves the rest by offset, limit or search. web_fetch never let it see a big page.
- The spill budget and the `read_artifact` window were one global 24 KB for every model, so a 1M-token model read
  a big page in about 18 windows.

## Fix

- `web_fetch` returns the whole page on both readers. The only cap left protects memory: the direct read stops at
  10 MB (`MAX_DIRECT_BODY_BYTES`, the same as the artifact store's `MAX_ARTIFACT_BYTES`, so downloading more could
  not be stored anyway) and adds a notice; a declared `content-length` above it is refused; the crawl4ai reply keeps
  its 8 MB cap. `webFetchMaxBytes`, `ResolvedWebToolsConfig.maxFetchBytes` and `truncateToBytes` are gone.
- `resolveMaxInlineToolResultBytes(configured, contextWindow)` in `artifact-spill.ts` is the one formula: an
  explicit `maxInlineToolResultBytes` wins; otherwise `contextWindow * 0.2` bytes (about 4 bytes per token, 5% of the
  window); 24 KB when the window is unknown (0); always clamped to 4 KB..1 MB. A 128K-token model gets 25.6 KB, a
  1M-token model 200 KB.
- `resolveSettings` no longer fills `maxInlineToolResultBytes`, so an unset value stays visible as `undefined`
  (`ProviderStateBuilder` passes it through).
- `prepareToolResultSpill` reads the task's model window before every tool dispatch, so a model switch mid-task
  changes the budget at once. `Task#toolResultInlineBudget` exposes it; `read_artifact` and the compact profile cap
  use it instead of recomputing from settings.
- The model-facing `read_artifact` description no longer names 24576 bytes: a weak model would otherwise pass that
  number as `limit` and lose the bigger window.
- The `ClineProvider.stateBuilder` snapshot now holds the three crawl4ai keys that #1383 added without updating it.

## Tests

- `WebFetchService.spec.ts`: a 200 KB page comes back whole on both readers; an endless body stops at exactly 10 MB
  with the notice; a declared 10 MB + 1 byte is refused. Mutations (cut at 50 KB on either reader, notice dropped,
  old x4 refusal) each turned their test red.
- `spillPolicy.spec.ts`: resolver cases (unknown window, 128K, 1M, clamps, explicit wins and is clamped, NaN).
  `presentAssistantMessage-partial-state.spec.ts`: the budget follows a model switch from 1M to 128K; an explicit
  8192 wins in both. `spillRoundTrip.spec.ts`: `read_artifact` reads a 200 000-byte window with that budget.
  `Task.spec.ts`: the compact cap uses the task's budget. Mutations (factor, window 0, fixed 24 KB in
  `read_artifact`, fixed getter) turned 8 tests red.
- Full `src` suite: 9683 passed; the 117 failures are the tree-sitter and `dist_assets` specs, which need a built
  `src/dist` that a fresh worktree does not have.

## Caveats

- Without an artifact store (a file system error) the task keeps the 24 KB fallback, as before.
- Converting a 10 MB HTML page with turndown can take a while; the 10 s timeout covers only the download.
