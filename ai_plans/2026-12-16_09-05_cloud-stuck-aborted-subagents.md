# Cloud web: aborted subagents stay "running" and Stop does nothing

Status: done

## Symptom

On 2026-12-15 about 19:33 to 20:12 UTC a fan-out of 31 parallel subagents (workspace `private-things`, Reddit
archive summaries, model `DeepSeek-V4.1-Flash-1214`) hit `400 invalid PNG: Invalid PNG signature.` (28 tasks) and
`400 animated GIF is not supported; provide a still image` (3 tasks). The next day the cloud web page still listed all
of them as running, and Stop on their pages changed nothing.

## Evidence

- `error_reports`: 7 `api_error` rows per task, then nothing. 7 is `UNATTENDED_MAX_API_RETRIES` + 1 attempts, so
  each subagent ended through `RetryHandler.endBackgroundTaskOnApiError` -> `abortTask()`
  (`src/core/task/RetryHandler.ts`).
- `task_messages`: the last message of every one of the 31 tasks is a final `api_req_retry_delayed`; no ask follows.
- The page's live state comes from the last `instanceState` snapshot the window sent
  (`self-hosted-cloudapi/src/realtime/hub.py`, `live_state`: `isRunning` or a waiting ask). The snapshot is dropped
  only when the window disconnects.

## Root cause

1. `src/extension/bridge.ts` `snapshot()` set `isRunning` from `task.taskStatus` alone. `TaskAskSay.taskStatus`
   derives the status from the pending ask, and "no pending ask" reads `Running`. `abortTask()` emits `TaskAborted`
   (which pushes a snapshot) while the aborted task is still registered and has no ask, so the snapshot said
   `isRunning: true`. A foreground task is rehydrated with a `resume_task` ask right after, and that snapshot corrects
   the page; a background subagent is not, so `isRunning: true` was the server's last word.
2. Stop from the web: `BridgeProvider.stopTask` finds no live task (the subagent is gone from the registry) and
   returns `false`. No task event follows, so nothing corrects the stale snapshot either.

## Fix

1. `snapshot()`: an aborted task is neither running nor waiting: `isRunning = !task.abort && (Running || Interactive)`
   and no `currentAsk`. An abort clears no pending ask, and the server's `live_state` checks the ask first, so a task
   aborted while it waited on the user would otherwise hang as "waiting". The getter itself stays: its other readers
   (`TaskSlot` running map, `BackgroundSubagents` parent check) never see an aborted task as a problem.
2. `BridgeOrchestrator.onRelayedCommand`: after a `StopTask` command, push the task's current snapshot. For a task
   the window no longer runs that is `isRunning: false` with no ask, which clears the page.

Both live in the shared bridge, so VS Code and the CLI get them.

Accepted: after a Stop of a foreground task, the extra snapshot can catch the rehydrated instance before its
`resume_task` ask and say running for a moment; the `TaskResumable` snapshot corrects it. Snapshots are emitted in
order of reading, so the last one is always the freshest.

## Tests

- `src/extension/__tests__/bridge.spec.ts`: snapshot of a task waiting on the user, an aborted task with no pending
  ask, and an aborted task with an unanswered ask.
- `packages/cloud/src/bridge/__tests__/BridgeOrchestrator.test.ts`: a relayed Stop sends the task's state.
- Mutation check: removing either fix turns its test red.

## Clearing the tasks already stuck

The live api keeps the stale snapshots in memory until the window that sent them disconnects. Reloading that VS Code
window (or restarting the api container) clears them now; after the VSIX with this fix is installed, Stop clears
them too.

## Left out (proposed separately)

The 400s themselves: images are typed by file extension only (`src/core/tools/helpers/imageHelpers.ts`
`readImageAsDataUrlWithBuffer`), with no signature check and no animated-GIF check, so a `.png` that holds HTML or
WebP, or an animated GIF, reaches the model and fails the whole request on every retry.
