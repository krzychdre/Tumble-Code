# Architecture map

Read this page before you change code that crosses a folder boundary. It names the parts of the repository, which
direction they may depend on each other, and the two paths almost every change touches: a message from the chat
panel to the extension, and a model answer from the provider back to the chat. Every change that moves a
boundary updates this page in the same pull request. For the level-0 overview and the detailed mechanism pages,
start at [docs/README.md](README.md).

Item names such as `CORE-R1` in code comments refer to the 2026-09-24 refactor plan. That plan is kept on the
`docs/refactor-plan-2026-09-24` branch (intentionally unmerged); what it achieved and what remains is summarised
in [`ai_plans/archive/2026-09/2026-09-27_simplification-roadmap.md`](../ai_plans/archive/2026-09/2026-09-27_simplification-roadmap.md). What each
ID in the code means is listed in [plan-ids.md](plan-ids.md).

## The workspaces

This is a pnpm monorepo: one repository holding several packages ("workspaces", listed in `pnpm-workspace.yaml`)
that depend on each other by name (`"@tumble-code/types": "workspace:^"`).

| Folder                        | Package name                                                   | What it owns                                                                                                                                                                          |
| ----------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`                        | `tumble-code`                                                  | The VS Code extension ("the host"): activation, `ClineProvider` (the chat panel's backend), `Task` (one agent conversation), tools, API providers, services. Built to `src/dist`.     |
| `src/shared/`                 | none (a folder, not a package)                                 | Code used by both the host and the webview. The webview imports it through the `@shared/*` path alias. It must stay browser-safe (see below).                                         |
| `webview-ui/`                 | `@tumble-code/vscode-webview`                                  | The React chat and settings UI that runs inside the VS Code webview (an embedded browser page).                                                                                       |
| `apps/cli/`                   | `@tumble-code/cli`                                             | The terminal client. It runs the built extension inside its own Node process and renders with Ink (React for terminals).                                                              |
| `apps/vscode-e2e/`            | `@tumble-code/vscode-e2e`                                      | End-to-end tests in a real VS Code.                                                                                                                                                   |
| `apps/vscode-nightly/`        | `@tumble-code/vscode-nightly`                                  | The nightly VSIX build.                                                                                                                                                               |
| `packages/types/`             | `@tumble-code/types`                                           | Zod schemas and TypeScript types shared by everyone: settings, providers, `ExtensionMessage` and `WebviewMessage`, the CLI runtime contract. Its only runtime dependency is zod.      |
| `packages/core/`              | `@tumble-code/core`                                            | Platform-agnostic logic (no `vscode`). Entry points: `.` (host), `./backoff`, `./browser` (webview-safe), `./cli`, `./fs` (`safeWriteJson`, `writeFileAtomic`), `./path`, `./redact`. |
| `packages/cloud/`             | `@tumble-code/cloud`                                           | `CloudService`: login, settings sync, sharing, the bridge to the self-hosted cloud API.                                                                                               |
| `packages/telemetry/`         | `@tumble-code/telemetry`                                       | `TelemetryService` and its clients.                                                                                                                                                   |
| `packages/agent-interchange/` | `@tumble-code/agent-interchange`                               | Reading and handing off sessions between Claude Code and Tumble Code (an MCP server plus readers).                                                                                    |
| `packages/vscode-shim/`       | `@tumble-code/vscode-shim`                                     | A fake `vscode` module so the extension can run outside VS Code (used by the CLI).                                                                                                    |
| `packages/build/`             | `@tumble-code/build`                                           | esbuild helpers and the extension's external modules list (`extensionExternals` in its `src/extension.ts`).                                                                           |
| `packages/config-*/`          | `@tumble-code/config-eslint`, `@tumble-code/config-typescript` | Shared lint and compiler settings.                                                                                                                                                    |
| `self-hosted-cloudapi/`       | none (Python)                                                  | The FastAPI cloud service the extension talks to. Not part of the pnpm graph.                                                                                                         |

## Allowed dependency directions

An arrow means "may import". Nothing may point back up; `packages/types` is a leaf.

```mermaid
graph TD
  src["src (extension)"] --> interchange[agent-interchange]
  src --> cloud
  src --> telemetry
  src --> core
  src --> types
  webview[webview-ui] --> coreBrowser["core/browser"]
  webview --> types
  webview -. "@shared/* alias" .-> shared["src/shared"]
  cli[apps/cli] --> core
  cli --> types
  cli --> shim[vscode-shim]
  cli -. "loads src/dist/extension.js at runtime" .-> src
  interchange --> core
  cloud --> core
  cloud --> types
  telemetry --> types
  core --> types
  nightly[apps/vscode-nightly] --> build
  src -. dev .-> build
```

`packages/cloud` imports `@tumble-code/core` for two things: the shared exponential-backoff helper
`backoffDelayMs` from `@tumble-code/core/backoff` (`RefreshTimer.ts`, `bridge/BridgeOrchestrator.ts`,
`retry-queue/RetryQueue.ts`), and `redactSecrets` from `@tumble-code/core/redact`, which every payload for the
cloud passes before it is sent (`TelemetryClient.ts`, `LlmExchangeClient.ts`, `bridge/BridgeOrchestrator.ts`). The
secret values it replaces come from the extension: `CloudService.createInstance` takes a `() => string[]` hook,
which `src/extension.ts` fills from `CloudSecretValues` (`src/core/config/CloudSecretValues.ts`, every profile's
keys and custom header values, read again on each change of the stored profiles or the secret storage). `core` must
therefore never import `cloud`.

Three checks enforce this (PKG-2, CORE-R10):

- The lint rule `boundaries/no-relative-import-outside-package` (`packages/config-eslint/boundaries.js`) rejects a
  relative import that leaves its own workspace, such as `../../../src/utils/x`. Import the other workspace by its
  package name and declare it in `package.json`, otherwise pnpm, turbo (the build cache) and knip (the unused-code
  checker) do not see the dependency.
- `src/eslint.config.mjs` forbids importing `vscode` in `src/shared`, because the webview bundles that folder and
  has no `vscode` module, nor importing the extension-only folders (`core`, `api`, `services` and the others).
  There are no exceptions: the last two vscode-bound files moved out to `src/activate/cloud-urls.ts` and
  `src/api/providers/utils/vsCodeSelectorUtils.ts`, and `packages/config-eslint/__tests__/boundaries.test.mjs`
  checks that the rule still rejects them under their old names.
- `src/__tests__/layering.spec.ts` pins four edges inside `src`: `ClineProvider` does not import `src/activate`
  (the commands find the open panels through `panelRegistry`, see below); `shared/modes.ts` imports neither
  `vscode` nor extension code (the host-side helpers are in `core/prompts/modeDetails.ts`); `McpHub`,
  `McpServerManager`, `WorkspaceTracker`, `DiffViewProvider` and `DiagnosticsCollector` depend on narrow interfaces
  listing only the members they use, not on the `ClineProvider` and `Task` classes; and `src/core/tools/*.ts`
  uses type-only imports of `Task` (no runtime value imports of `core/task/Task`, breaking the tool↔Task import cycle).
- One `ClineProvider` serves one panel (the sidebar or one editor tab). What concerns all panels of the window lives
  in `src/core/webview/panelRegistry.ts`: the set of live providers (each registers itself on construction and
  leaves when its dispose ends), which panel the user was in last, the task host lookup for the bridge, state pushes
  to every panel, and the merged working-tasks map every panel shows. The commands, the URI handler, the API, the
  bridge and `extension.ts` ask the registry, never a static on `ClineProvider`.

## The CLI runtime contract

The CLI does not talk to the extension over a network. `apps/cli/src/agent/extension-host.ts` loads
`src/dist/extension.js` into its own process, redirects `require("vscode")` to the shim and calls `activate()`.
The two sides agree on nine environment variables and two `globalThis` slots, all spelled in one place:
`packages/types/src/cli-runtime.ts` (`CLI_RUNTIME_ENV`, `readCliRuntimeEnv`, `CLI_RUNTIME_GLOBAL_SLOTS`,
`setCliRuntimeGlobals`). Use those names instead of string literals. `packages/vscode-shim` still reads the two
slots by literal name, so renaming a slot means changing both. `TelemetryPropertiesSource.getAppProperties`
(`src/core/webview/TelemetryPropertiesSource.ts`, which `ClineProvider.getAppProperties` delegates to) turns
`ROO_CLI_RUNTIME` and `ROO_CLI_VERSION` (the CLI package version) into `clientKind` (`vscode` or `cli`) and
`clientVersion`, which every telemetry event, error report and LLM exchange carries to the cloud.

The CLI also gets the editor's settings through a file. In VS Code (not inside the CLI) the extension writes the
`vscode` section of `~/.roo/settings.json` on every `ContextProxy` or secret-store change
(`src/core/config/cliSettingsMirror.ts`, under the file's lock): the global settings and the code index's two keys
(the active embedder's and Qdrant's). The CLI sends the code index, its own `codeIndex` entry over the mirrored one,
as `saveCodeIndexSettingsAtomic` (`apps/cli/src/lib/utils/code-index-settings.ts`), and passes `vscode.settings` to
the extension host under its own settings. The provider profiles need no copy: the `profiles` section of the same
file is the one store both read and write. The CLI starts each session with `cliSessionStart` (the mode, and the
override of its provider flags or of an `--ephemeral` run), see [07-cli.md](07-cli.md#provider-profiles).

## Where settings defaults live today

Settings are stored by `ContextProxy` (`src/core/config/ContextProxy.ts`) under the keys and schemas in
`packages/types/src/global-settings.ts` and `provider-settings.ts`. The default for an unset value comes from one
table, `SETTINGS_DEFAULTS` in `packages/types/src/settings-defaults.ts` (CORE-R1). `ProviderStateBuilder`
(`src/core/webview/ProviderStateBuilder.ts`) applies it with `resolveSettings` when it builds `getState()` and the
webview state; the settings form reads it through `webview-ui/src/components/settings/schema.ts`. When you add a
setting, add its default to that table. Code that reads a possibly unset value writes
`?? SETTINGS_DEFAULTS.key`, never a literal such as `?? true` or `|| 5`.

## Where a string lives

User-visible text sits in one of three places, and a string belongs to exactly one of them:

- `src/i18n/locales/` — strings shown by the extension host itself (VS Code notifications and quick picks,
  error messages raised in `src/`, `apps/cli` output routed through the host). Loaded by
  `src/i18n/setup.ts` into its own i18next instance; keys are written as `t("namespace:key")`.
- `webview-ui/src/i18n/locales/` — strings rendered by the React UI. A separate i18next instance; the webview
  also names keys as `t("namespace:key")`, but the two instance's namespaces are unrelated even when they share a
  name (`marketplace`, `common`, `mcp`, `worktrees` exist in both trees with different content).
- `src/package.nls.*.json` — VS Code contribution-point strings (command titles, configuration descriptions).
  Flat keys, one file per locale, consumed by VS Code itself.

Two CI gates police them (R3-3a, R3-10): `node scripts/find-missing-translations.js` fails when a non-English
locale lacks a key that English has (all three areas, key-completeness), and
`node scripts/find-unused-i18n-keys.mjs --check` fails when an English key of either i18next tree is referenced
by no source file. The unused-key scan is per tree: a host key counts as used only when `src`, `apps` or
`packages` names it, so a webview-only usage keeps a webview key alive but never a host key.

## From the webview to a handler

1. A component calls `vscode.postMessage({ type: ..., ... })` (`webview-ui/src/utils/vscode.ts`) with a
   `WebviewMessage` (`packages/types/src/vscode-extension-host.ts`, which assembles the message type names from one
   file per domain in `packages/types/src/vscode-extension-host/`).
2. `ClineProvider.setWebviewMessageListener` receives it and calls `webviewMessageHandler`
   (`src/core/webview/webviewMessageHandler.ts`), which looks the type up in the routing table of
   `src/core/webview/messageHandlers/` (one module per domain, assembled in `index.ts`). Find your handler by the
   message type string; a new message gets its name in the domain's types file and its handler in the module of the
   same name (each module is typed to its domain, so a handler in the wrong module does not compile).
   `messageHandlers/__tests__/registry.spec.ts` checks that every routed type has exactly one handler.
3. The answer goes back as an `ExtensionMessage` through `ClineProvider.postMessageToWebview` or one of the
   `postStateToWebview*` methods, and `ExtensionStateContext.tsx` merges it into React state (`case "state"`,
   `case "messageUpdated"`).

## From a provider stream to a chat row

1. `buildApiHandler` (`src/api/index.ts`) picks a provider class in `src/api/providers/`; its `createMessage`
   returns an `ApiStream` of chunks (`text`, `reasoning`, `tool_call_*`, `usage` and six more; see
   `src/api/transform/stream.ts`). Providers on the Chat Completions wire format share
   `src/api/transform/chat-completions-stream.ts` (API-7); the others parse their own format.
2. `TaskApiLoop.attemptApiRequest` (`src/core/task/TaskApiLoop.ts`) iterates the stream and hands each chunk to
   `TaskStreamProcessor.processChunk`, which turns text and reasoning into `say(...)` calls and delegates tool-call
   chunks to `StreamToolCallHandler` (partial/final tool_use blocks) which drives `presentAssistantMessage` (tool
   execution); `AssistantMessageAssembler` builds and saves the finished assistant message to API history.
   Claude's signed thinking blocks arrive as `thinking_block` chunks; whether they are stored and which of them a
   later request sends back is decided in one place, by the model's catalog field `thinkingBlocks` and whether the
   request thinks (the same `getClaudeThinking` call the Claude handlers make), in
   `src/core/task/thinkingHistory.ts` (`ApiRequestBuilder.buildRequestMessages` applies it).
3. `TaskAskSay` records the result as a `ClineMessage`; `TaskMessageLog.addToClineMessages` pushes a state update and
   `TaskMessageLog.updateClineMessage` sends a `messageUpdated` message for a streaming partial. Each post carries
   the whole message and the webview re-renders the chat for it, so a streaming message's partial updates are posted
   at most once per `PARTIAL_UPDATE_POST_INTERVAL_MS` (100 ms); a held update goes out when the interval ends, before
   any other post of the task, or is replaced by the message's final post.
4. In the webview, `ChatView.tsx` shapes the message list (`modifiedMessages`, `visibleMessages`,
   `groupedMessages`) with the pure functions in `webview-ui/src/components/chat/rows/` (WEB-1) and renders one
   `ChatRow` per entry.

## Images on their way to a model

Every image a model gets passes `fitImageForModel` (`src/core/images/`): its format comes from its header
(`imageFileSize` in `packages/core`, which the CLI's image drawing shares), an animated GIF becomes its first and last
frames, and an image over the model's limits is scaled down; one that cannot be sent becomes a text note. Two entry
points lead there:

1. Reading a file as an image: read_file and `@image` mentions share `readImageForModel`
   (`src/core/tools/helpers/imageHelpers.ts`).
2. Every write to the API history, the funnel all other images go through (pasted images, MCP results, feedback, a
   resumed task's stored history): `TaskMessageLog.addToApiConversationHistory` (user messages),
   `flushPendingToolResultsToHistory` and `overwriteApiConversationHistory` pass their content through
   `fitImageBlocks`, which fits the blocks in parallel. An image that already fits passes unchanged after a header
   read. `TaskMessageLog` keeps the limits the history was last fitted to; when a write finds other limits (a mode
   switch, a learned limit), it refits the whole history. Images are replaced inside the messages, so the history
   array stays the one other code holds. A worker failure leaves the image as it was in the history (read_file
   reports it); only a cause in the image itself turns it into a note.

Decoding and scaling run in a second `workerpool` worker, `src/workers/fitImage.ts` (Jimp, and omggif with fast-png
for a GIF's stills; at most two workers), because decoding on the extension host's thread freezes it for seconds.
The extension host reads only an image's header. Every GIF goes to the worker whole (`fitGif` in `gifStills.ts`),
because telling a still GIF from an animated one means parsing it; its stills are fitted in the same round trip.
Both `src/esbuild.mjs` and `apps/vscode-nightly/esbuild.mjs` build the worker, and `packages/build`'s build-options
spec checks that their worker lists match and that `extension.js` bundles none of the three decoders. Code on the
extension host never imports a value from a module that imports them: what both sides share lives in
`imageFitRules.ts`.

The limits (`imageLimitsForModel`, `src/core/images/imageLimits.ts`) are the model info's `maxImageSide`,
`maxImagePixels` and `maxImageTokens` (counted in square cells of `imagePatchSize` px, 28 when unset), a learned area
only when the model info sets none of the three, and the `maxImageFileSize` byte limit, counted as base64 like
providers count it. OpenAI-compatible profiles set them, and `maxImagesPerRequest`, in the model settings. A WebP cannot
be decoded: it goes out unchanged over a size limit (the provider scales it down) and becomes a note only over the
byte limit. A limit is learned in `TaskApiLoop`'s first-chunk catch from
two refusal texts (vLLM's encoder cache and "At most N image(s)"): `learnFromImageRefusal` stores it, the history is
refitted and the request sent again at once, at most three times per request. A refusal of a limit the model info
sets teaches nothing and reaches the user. The learned limits live in
`image-limits.json` in the cache folder, loaded on activation into one map per extension host (so parallel subagents
share it), keyed by provider, profile base URL and model id, each for 7 days. `modelSeesImages` (the model info's
`supportsImages` and no learned "no images") decides whether read_file reads images and offers `image_region`;
`maxImagesForModel` (0 without images, else the model info's `maxImagesPerRequest` or the learned count) decides how
many of the newest image blocks a request carries (`maybeRemoveImageBlocks`); the stored history keeps them all.

## Do not touch without a dedicated item

These look odd but encode tested race fixes or deliberate contracts. Change them only in a planned item with the
named tests in place. This list is now the authoritative copy (the plan it was taken from is gone).

- State delivery to the webview: `clineMessagesSeq`, the three `postStateToWebview*` variants, the `sourceTaskId`
  routing in the webview state merge. The variants live in `WebviewStatePusher` (`src/core/webview/`)
  since S1; ClineProvider delegates to it one-for-one.
- Task control: `cancelTask` and the abort ordering, the global `lastGlobalApiRequestTime` rate limit,
  `TaskHistoryStore` (`src/core/task-persistence/`).
- Model compatibility: the legacy `read_file` `files` shape and the tool-name aliases (weak models still send
  them); the per-protocol message converters in `src/api/transform/`; the provider registries
  (`packages/types/src/provider-registry.ts`, `src/api/runtime-provider-registry.ts`); the flat
  `providerSettingsSchema` (generated from `providerConfigSchemas` and `providerCredentialFields` since S4;
  `provider-schema-derivation.spec.ts` pins its keys, their order and their types); the runtime values of
  `TelemetryEventName`.
- Public shapes: `ExtensionMessage` and `WebviewMessage` (change them only additively).
- UI behavior: `webview-ui/src/hooks/useScrollLifecycle.ts` and the ChatRow height contract; the CLI's Ink render
  pipeline (`streamCommit.ts`, `TailViewport.tsx`, the `useInsertionEffect` ordering, `theme.dimmed`, and the image
  marker expansion in `imageStdout.ts`: markers may only appear in `<Static>` output).
- Packaging: `extensionExternals` in `packages/build/src/extension.ts` and the `--no-dependencies` VSIX packaging;
  the security pins in the root `pnpm.overrides`.
- Whole areas: `packages/vscode-shim`, `src/core/memory`, `apps/vscode-nightly`, `scripts/agent-bench`.
- Cloud API (`self-hosted-cloudapi/`): the monotonic `ON CONFLICT` upsert, `response_model_exclude_none=True`,
  share returning 404 for unknown tasks, the `/bridge` socket path, the database bootstrap classification, SQLite
  as the test database (only the recall search also runs on Postgres, `tests/test_recall_pg.py`), the denormalized summary columns.
