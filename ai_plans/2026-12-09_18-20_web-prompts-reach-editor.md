# Prompts typed on the cloud web page reach the task and show in VS Code and the CLI

Status: done on branch `feat/web-prompts-reach-editor`.
Related plans: `2026-12-09_18-40_web-start-session.md` (the stacked branch that starts a new session from a project's page).

Touched:

- `src/core/task/Task.ts`, `src/core/task/TaskAskSay.ts` (`submitUserMessage`, `isWaitingForAnswer`)
- `src/core/webview/ClineProvider.ts` (`resumeStoppedTask` with a message), `src/extension/bridge.ts`
- `packages/cloud/src/bridge/` (`commandHandlers.ts`, `types.ts`, `BridgeOrchestrator.ts` registers `clientKind`), `packages/types/src/telemetry.ts` (`ClientKind`)
- `apps/cli/src/agent/transcript-reducer.ts`, `transcript-printer.ts`, `apps/cli/src/ui/hooks/useTaskSubmit.ts`, `apps/cli/src/ui/types.ts`
- `self-hosted-cloudapi/src/realtime/hub.py`, `sio.py`, `src/web/static/live.js`

## Symptom

The owner asked that every prompt typed in the web GUI be visible in the VS Code extension and in the CLI.

## What was happening

A web prompt is a bridge `message` command; the extension calls `Task.submitUserMessage`, which called
`handleWebviewAskResponse("messageResponse", text)`. Three ways it never showed up:

1. **The task was working.** Nothing waited for an answer; the next `ask()` clears `askResponse` before it waits
   (`TaskAskSay.ts`, the three `askResponse = undefined` resets), so the message was dropped without a trace. The VS
   Code chat queues a message typed in that state (`queueMessage` -> `MessageQueueService`); the queue is drained by
   the next ask and becomes a `user_feedback` row.
2. **No window had the task open** (a finished task whose page is still open, a task closed in VS Code).
   `dispatchBridgeCommand` looked the task up, found nothing and returned; the server had already answered the browser
   with success. The server also sent such a command to the user's newest window, whatever folder it had open.
3. **The CLI.** `transcript-reducer.ts` skipped every `say: user_feedback`, because the TUI prints what the user
   types itself. A reply typed on the web page never passes through the TUI, so the CLI never showed it (nor the
   user's replies in a resumed task's history).

## Fix

1. `submitUserMessage` answers only when `askSay.isWaitingForAnswer()` (the last message is a complete ask the task
   still waits on, with no answer yet); otherwise it queues the message, exactly like the chat.
2. A `message` for a task this window does not run calls `provider.resumeTask(taskId, {text, images})`;
   `ClineProvider.resumeStoppedTask` shows the task and answers its `resume_task` or `resume_completed_task` ask with
   the text (the Resume button still answers only `resume_task`, with yes). The window registers its `clientKind`,
   and the server sends a command for a task no window streams to the newest VS Code window on the task's folder
   (`ConnectionRegistry.extension_sid(..., folder)`); with none open it answers `folder closed`, shown on the page
   as "Open this task's folder in VS Code first". A task stored without a folder still goes to the newest window.
   The CLI is never chosen there: its transcript has no notion of a task switched under it.
3. The CLI reducer shows a `user_feedback` as a user row unless it is the echo of a row typed in the TUI: the TUI
   marks such rows `awaitsEcho` (every message but a new task's prompt), and the first unclaimed row with the same
   text claims the echo (its id goes into the seen set, so a row is claimed once). Print mode writes the row under
   `[user]`.

## Tests

- `Task.spec.ts`: answers a waiting ask; queues while working, while the ask streams, after a later message and when
  already answered.
- `ClineProvider.resumeStoppedTask.spec.ts`: a message answers both resume asks with its text.
- `commandHandlers.test.ts`: a message for a task this window does not run resumes it with the message.
- `transcript-reducer.test.ts`, `transcript-printer.test.ts`, `useTaskSubmit.test.tsx`: web replies shown once across
  replayed pushes, typed replies not twice and claimed once, resumed history shows the reply, `[user]` printed once,
  `awaitsEcho` set for replies and not for a new task's prompt.
- `test_bridge.py`: folder routing skips the CLI and other folders; `folder closed` when no window of the folder.
- Mutation checks (each turned a test red, then restored): dropped the `clientKind` condition in the registry, the
  `lastMessageTs` clause of `isWaitingForAnswer`, the claim-once check in the reducer, `resume_completed_task` for a
  message.

## Notes

- Windows built before this change do not send `clientKind`, so a prompt or Resume for a task they do not run answers
  `folder closed` until the window runs the new build.
- A reply the TUI typed whose echo never comes (an ask answered without `user_feedback`) keeps its mark; a later
  identical reply from the web would then be taken as its echo. Rare enough to leave.
