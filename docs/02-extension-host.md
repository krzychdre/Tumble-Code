# Level 2: the extension host

The extension host is the `src/` workspace, bundled by esbuild into `src/dist/extension.js`. VS Code (or the CLI)
loads it and calls `activate()`.

## Activation

`activate()` in `src/extension.ts` builds the long-lived singletons in dependency order. Steps marked "background"
are not awaited.

```mermaid
flowchart TD
  A[load .env if present] --> B[output channel, logger, perf counters]
  B --> C{CLI in codexAuthOnly mode?}
  C -- yes --> Z[return early]
  C -- no --> D[network proxy, cloud URLs, custom tool path]
  D --> E[migrateFromRooCline - background]
  E --> F[TelemetryService<br/>no client yet, the cloud one registers at cloud start]
  F --> H[i18n, TerminalRegistry, Codex OAuth]
  H --> I[ContextProxy - awaited<br/>settings + secrets cache]
  I --> J[memory paths]
  J --> K[one CodeIndexManager per workspace folder - background]
  K --> L[new ClineProvider sidebar]
  L --> M[cloud start - background:<br/>CloudService.createInstance, profile sync, state push]
  L --> N[register webview view provider, registerCommands]
  N --> O[worktree auto-open, settings auto-import - awaited]
  O --> P[diff content provider, URI handler,<br/>code actions, terminal actions, .roo watchers]
  P --> Q[return API object]
  M -. once settled .-> R[remote-control bridge]
```

The cloud start runs in the background (`src/extension/cloudStartup.ts`, P9): the webview and the commands never
wait for it, and a failed start only means local-only mode. It counts as "starting" until it settles or 10 s pass;
in that window `CloudService.hasInstance()` is false and a Clerk sign-in callback (`handleUri`) waits for it. When the start settles, activation pushes a fresh state to a
visible webview (which may have shown signed-out cloud facts) and sets up the remote-control bridge.

Diagnostics go through `logger` (`src/utils/logging`), configured as the first step of `activate()`. It writes one
line per call (time, level, optional `[scope]`) to the Tumble Code output channel; `debug` lines only while the
`tumble-code.debug` setting is on. A development host also copies every line to the console; the CLI gets a console
copy of errors only, which it moves to its debug log file. `console.*` is an ESLint error in `src/` outside
`src/shared` (bundled into the webview too), the workers (`src/workers`: token counting, image fitting) and
`i18n/setup.ts` (runs before activation).

`deactivate()` flushes pending chat-message saves, removes cloud listeners, stops MCP servers, shuts telemetry
down, cleans terminals and disposes the tree-sitter parsers.

Helpers live in `src/activate/`: `registerCommands.ts`, `registerCodeActions.ts`, `registerTerminalActions.ts`,
`handleUri.ts`, `handleTask.ts`, `CodeActionProvider.ts`, `cloud-urls.ts`.

## ClineProvider: the panel's backend

`src/core/webview/ClineProvider.ts` implements `WebviewViewProvider`. One instance serves the sidebar; editor-tab
panels get their own instance. It owns the webview lifecycle, the current task and the state sent to the panel.
The rest of its old responsibilities moved into collaborators it creates in its constructor, each receiving a
small "host" object instead of the whole provider:

```mermaid
graph TD
  CP[ClineProvider]
  CP --> SB[ProviderStateBuilder<br/>getState and the webview state]
  CP --> SP[WebviewStatePusher<br/>postStateToWebview family]
  CP --> TS[TaskSlot<br/>the foreground task, tasks working off screen]
  CP --> HG[TaskHistoryGateway<br/>history list operations]
  CP --> DS[DelegationService<br/>parent and child task hand-over]
  CP --> MB[ModeProfileBinding<br/>mode to profile, profile activation]
  CP --> CS[CloudProfileSync<br/>org profiles from the cloud]
  CP --> BR[BackgroundTaskRunner<br/>memory writers, parallel subagents]
  CP --> SR[SubagentRegistry<br/>live subagent summaries]
  CP --> WH[WebviewHtml<br/>HTML and HMR page]
```

### The task slot

`ClineProvider` holds exactly one foreground task, the one the chat shows, in `TaskSlot`
(`core/webview/TaskSlot.ts`): `createTask` clears the current top-level task before setting a new one, and
`DelegationService` clears the parent before it opens a child. The parent is re-created from history when the
child finishes. `TaskSlot.set` (provider method `setCurrentTask`, formerly `addClineToStack`) emits `TaskFocused`
and runs provider preparation (for example the LM Studio model preload); `TaskSlot.clear` (provider method
`clearCurrentTask`, formerly `removeClineFromStack`) aborts the task, removes its listeners and repairs a
delegated parent if needed. `TaskSlot.replaceInPlace` is the flicker-free rehydrate path used by
`createTaskWithHistoryItem` when the reopened task is the current one.

The slot also keeps the tasks the user left while they were still working ("detached"). The navigation paths
(opening another task, a new task, the home screen) call `leaveCurrentTask`, which clears with `keepRunning`: a
task that works (its loop started, not aborted, its last message not a completion, resume or failed-request
ask) is detached instead of aborted and keeps its listeners; a task at rest is aborted as before. Every other
caller, and the CLI, still aborts. A detached task is aborted and dropped once it comes to rest (`TaskIdle`,
`TaskResumable`, `TaskAborted`), so the set only holds working tasks. `showTaskWithId` puts a live instance back
into the slot (`findLiveInstance`) instead of rebuilding it from history. A task off screen does not drive the
chat view (`TaskMessageLog` posts nothing for it, checkpoint and condense posts go through `postMessageForTask`)
nor follow the panel's profile changes. Delegation follows the placement: a detached parent hands over to a
detached child in the child's own mode and profile, and a detached child that completes resumes its parent off
screen unless the user is looking at it. `TaskSlot.getRunningTasks` (the slot occupant plus the detached tasks
that work, plus the panel's live parallel subagents) gives each panel's own working tasks;
`ClineProvider.getRunningTasksOfAllPanels` merges them over every live panel of the window, and that merged map
reaches every webview as `runningTasks`, which the history rows show as a spinner or an attention icon. A task
event in any panel (and the start of a panel's dispose) asks every panel to post `runningTasksUpdated` when its
view holds a different map. Only the display is shared: which panel owns a task stays with its `TaskSlot`.
See `ai_plans/archive/2026-10/2026-10-07_12-31_keep-tasks-running-in-background.md` and
`ai_plans/archive/2026-10/2026-10-14_16-02_running-tasks-across-panels.md`.

### Several panels at once

The sidebar and any number of editor tabs can be open together, one `ClineProvider` each, all sharing one
`ContextProxy`. The "Open In New Tab" button in a Tumble tab's title bar, Alt+click on the Tumble button of a
file editor and the "Tumble Code" status bar item open another tab, in the group of the tab used last. Each provider
records when the user was last in its panel (resolved, a tab focused, the sidebar shown); the static lookups the
commands use return the most recent one: `getEditorTab` (the reveal of the editor title button), `getVisibleInstance` (the
title-bar buttons) and `getLastActiveInstance` (the focus commands). A provider whose tab closed is skipped at once,
before its async dispose ends. A click in a tab's webview (`focusPanelRequest`) reveals that tab itself. A task runs
in one panel only: `showTaskWithId` for a task that another panel runs shows it there (`findTaskHost`) instead of
building a second `Task` with the same id. The task history is one shared `TaskHistoryStore`: a write
through one panel's `TaskHistoryGateway` (a new task, a pin, a delete) is echoed by the store to the other panels'
gateways, which push it to their webviews as `taskHistoryItemUpdated` / `taskHistoryItemDeleted`. See `ai_plans/archive/2026-10/2026-10-14_14-45_multiple-editor-tabs.md`.

### Getting state to the panel

The panel never reads host memory; it receives snapshots and deltas.

| Method                                      | Sends                                                                   |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `postStateToWebview`                        | Full `state`; the task history list only when it changed                |
| `postStateToWebviewWithoutTaskHistory`      | `state` without the history list                                        |
| `postStateToWebviewWithoutClineMessages`    | `state` without chat rows (and without `clineMessagesSeq`)              |
| `postClineMessageAdded`                     | One `messageAdded` row when that is enough (`canSendClineMessageAlone`) |
| `postEditedClineMessage` / `messageUpdated` | One changed row, for example a streaming partial                        |

Every snapshot that carries chat rows is stamped with a growing `clineMessagesSeq`. The panel ignores a snapshot
older than the one it already has, so a slow full-state push cannot overwrite newer streamed rows. This, the three
`postStateToWebview*` variants and the `sourceTaskId` check on `messageUpdated` are on the "do not touch" list in
[architecture.md](architecture.md). The method bodies live in `WebviewStatePusher`
(`core/webview/WebviewStatePusher.ts`), which also owns the per-webview bookkeeping (`webviewAcceptsMessageAdded`,
the remembered message list); `ClineProvider` keeps one-line delegating methods so the Task classes and the
message handlers keep calling the provider.

## From a panel message to a handler

```mermaid
sequenceDiagram
  participant W as webview-ui component
  participant P as ClineProvider
  participant H as webviewMessageHandler
  participant R as messageHandlers/index.ts
  participant D as domain module

  W->>P: vscode.postMessage({ type, ... })
  P->>H: onDidReceiveMessage
  H->>R: look up type
  R->>D: handler(ctx, message)
  D-->>P: side effect (task, settings, files...)
  P-->>W: ExtensionMessage (state, messageUpdated, action...)
```

`src/core/webview/messageHandlers/` has one module per domain (settings, codeIndex, messageEdits, mcp, history,
...), about 140 routed message types in total. `registry.spec.ts` checks that every routed type has exactly one
handler and pins their count. A new message type gets its handler in the module of its domain and raises that count.

## Services

Long-lived helpers the task and the provider use. Each folder is self-contained.

| Folder                               | Purpose                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------- |
| `services/mcp`                       | MCP servers: `McpHub` with connection manager, config store and watcher, tool catalog |
| `services/code-index`                | Semantic code search: embedders, Qdrant client, scanner, file watcher                 |
| `services/checkpoints`               | Shadow git repository per task for reversible edits                                   |
| `services/tree-sitter`               | Code definition extraction for `list_code_definition_names` and the index             |
| `services/web`                       | `web_search` and `web_fetch`, with an SSRF guard on the target address                |
| `services/marketplace`               | Remote catalog of modes and MCP servers, and the installer                            |
| `services/skills`                    | Skills discovery and invocation                                                       |
| `services/command`                   | Built-in slash commands (`/init`); the `/` menu lists skills next to them             |
| `services/roo-config`                | Resolution and watching of `.roo/` folders                                            |
| `services/glob`, `ripgrep`, `search` | File listing, content search, fuzzy file search for `@` mentions                      |
| `core/memory`                        | Auto-memory: extraction after tasks, consolidation, recall (do not touch)             |
