# Memory dream at start-up and after the extraction settles

Status: in review (branch `feat/dream-on-startup-and-after-write`)

Related plans: [2026-09-25_memory-writers-single-shot](archive/2026-09/2026-09-25_memory-writers-single-shot.md)
(the dream as one small completion). A parallel branch changes the dream's session gate to count only the project's
own sessions; this branch does not touch the gate.

Touched:

- `src/extension.ts`: a dream per workspace folder at activation
- `src/core/webview/BackgroundTaskRunner.ts`: `startAutoDream`, the one call into `executeAutoDream`
- `src/core/webview/ClineProvider.ts`: the runner's host gets the dream settings and the history read
- `src/core/webview/TaskHistoryGateway.ts`: `readTaskHistory`, a history read that works while the provider is
  being disposed
- `src/core/task/TaskLifecycle.ts`: the dream runs after the extraction instead of next to it
- `src/core/memory/extractMemories.ts`: `executeExtractMemories` resolves once its run has settled

## Symptom

The dream (the memory consolidation, `src/core/memory/autoDream.ts`) writes its last run time as the mtime of
`.consolidate-lock` in the memory directory. Checked on 2026-11-29 across `~/.claude/projects/*/memory` (Tumble shares
those directories with Claude Code, `autoMemoryShareWithClaudeCode: true`):

- About 30 memory directories had no `.consolidate-lock` at all, among them `reymont` (20 notes), `glm5-2` (21),
  `jurasz-ai` (16), `voicebot-server` (15) and `irrigationController` (11). Their projects are worked on in Claude
  Code only; Tumble's task history has no task for most of them.
- `Roo-Code` (220 notes) had its last dream on 2026-11-12 16:06. The 24 h gate opened on 2026-11-13 16:06, but the
  last Tumble task in that folder ended on 2026-11-13 11:14. Every session since was a Claude Code session.
- The live log `~/.config/Code/logs/20261127T082754/window2/exthost/output_logging_20261127T083019/1-Tumble-Code.log`
  has, right after `Disposing ClineProvider instance for tab view`:
  `2026-11-29T00:00:49.586Z [error] [memory] autoDream trigger failed: ClineProvider is disposed`.

## What was happening

1. The only trigger was the end of a Tumble task: `TaskLifecycle.triggerMemoryBackgroundWriters`
   (`src/core/task/TaskLifecycle.ts:799` on `352cc9e38`). A project that never ends a Tumble task never gets a
   dream, even though its memory directory is shared with Claude Code and grows there.
2. At task end the extraction and the dream started side by side (`TaskLifecycle.ts:815` and `:839`).
   `executeExtractMemories` returned before its run finished (`src/core/memory/extractMemories.ts:306-366`), so the
   dream could scan the directory before the extraction's new notes were on disk.
3. Closing an editor tab disposes its `ClineProvider` (`isDisposed` set) and then aborts its task
   (`ClineProvider.dispose` -> `clearCurrentTask` -> `TaskSlot.clear` -> `destroy` -> `abortTask`, the stack in the
   same log a few lines below). A task waiting at its completion ask runs the writers on that abort. The dream read the
   history with `provider.getTaskHistory()` (`TaskLifecycle.ts:840`), which goes through
   `TaskHistoryGateway.getStore` (`src/core/webview/TaskHistoryGateway.ts:225-228`): it throws
   `ClineProvider is disposed`. The rejection was caught and logged, and that dream was lost.

## Failure surface (before/after)

| Scenario                                                        | Before                                   | After                                                                                                 |
| --------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Project used only in Claude Code, opened in Tumble              | never consolidated                       | dream at activation, gates apply                                                                      |
| Project with Tumble tasks, last task before the 24 h gate opens | waits for the next Tumble task           | also runs at the next start-up                                                                        |
| Task end, extraction writes notes                               | dream may scan before they land          | dream starts after extraction settled                                                                 |
| Task end, extraction fails                                      | dream runs                               | dream runs (failure only logged)                                                                      |
| Editor tab closed while its task waits at completion            | dream lost ("ClineProvider is disposed") | dream runs                                                                                            |
| CLI run                                                         | task-end dream only                      | same activation path, start-up dream too                                                              |
| Several folders in one window                                   | n/a                                      | one call per folder; the 10 min scan throttle is kept per memory directory, so each folder is checked |

## Fix

- `BackgroundTaskRunner.startAutoDream({ cwd, isMainAgent, foreground, taskId? })` is the one place that builds the
  `executeAutoDream` context: settings from `host.getAutoDreamConfig()`, history from `host.getTaskHistory()`
  (passed as is; the session gate picks this project's sessions), and a query that reads `foreground()` when
  the dream asks. The lazy profile matters for the CLI, which hands its profile to the extension after activation.
- `src/extension.ts`: after the sidebar provider exists, each `vscode.workspace.workspaceFolders` entry gets
  `startAutoDream({ cwd, isMainAgent: true, foreground: () => contextProxy.getProviderSettings() })`, fire and forget.
  The gates (enabled flags, hours since the last dream, sessions, lock) stay in `executeAutoDream`, so a start-up
  within 24 h of the last dream costs one history read and one `stat`. The CLI activates the same `extension.ts`
  with its working directory as the only folder, so it is covered without CLI code.
- `TaskLifecycle.triggerMemoryBackgroundWriters` chains `startAutoDream` after `executeExtractMemories` (a failed
  extraction is logged, then the dream still starts). `executeExtractMemories` now awaits its run before it
  resolves; its run never rejects.
- `TaskHistoryGateway.readTaskHistory()` reads all items through a short-lived handle of the shared
  `TaskHistoryStore` (acquire, `getAll`, dispose), which does not depend on the provider being alive. The runner's
  host uses it. While another panel holds the store the acquire only bumps its reference count.

## Tests

- `extractMemories.spec.ts`: `executeExtractMemories` resolves only after the memory file is written.
  Mutation: dropping `await run` turns it red.
- `TaskLifecycle.abort-memory-writers.spec.ts`: the dream starts only once the extraction settled, with the task's
  cwd, id, main-agent flag and profile; it still starts when the extraction failed. Mutation: starting the dream
  next to the extraction turns both red.
- `BackgroundTaskRunner.spec.ts`: `startAutoDream` hands the dream its settings, the task history and the task id;
  the query uses the profile current at question time; an improvement is reported. Mutation: building the query
  eagerly (`expected 'anthropic' to be 'openai'`) turns one red.
- `extension.spec.ts`: each folder open at activation gets one `startAutoDream` call, and its `foreground` reads the
  current profile. Mutation: an empty folder loop turns it red.
- `TaskHistoryGateway.spec.ts`: after dispose `getTaskHistory` throws, `readTaskHistory` still returns the items and
  releases its handle. Mutations: delegating to `getTaskHistory`, and dropping `handle.dispose()`, each turn it red.
- The tests that pinned the history passing and the `onImproved` toast in `TaskLifecycle` moved to
  `BackgroundTaskRunner.spec.ts`, where that code now lives. `Task.completion-memory-writers.spec.ts` spies
  `startAutoDream` instead of `executeAutoDream`.

## Notes

- A folder added to the workspace after activation gets no start-up dream; its next task end still triggers one.
- A dream that is still running when the process ends (a short CLI command, a window closing) leaves a lock with a
  fresh mtime and a dead PID, so the next dream waits 24 h. That was already true for the task-end dream.
- The `ClineProvider` closure `getTaskHistory: () => this.taskHistory.readTaskHistory()` has no test of its own; the
  gateway method it calls does.
