# A completion that takes a queued message does not end the task in the CLI

Status: done on branch `fix/queued-reply-keeps-task-running`.
Related plans: `2026-12-09_18-20_web-prompts-reach-editor.md` (web messages sent while a task works are queued).

Touched: `src/core/task/TaskAskSay.ts`, `apps/cli/src/agent/events.ts`, `apps/cli/src/agent/transcript-reducer.ts`, their tests.

## Symptom

Live check of #1450 on 2026-12-09 against the deployed cloud: `tumble -p` with a fake model that answers after 8 s;
a socket.io client in the role of the browser sent "hello from the web" 2 s into the request (ack `success`). The CLI
printed `[task complete]` after the first answer and exited; the model got no second request, so the message was
lost after all.

## What was happening

The message was queued (`Task.submitUserMessage`, #1450). At the task's next ask, `completion_result`, `ask()` adds
the ask message and then takes the queued message as its answer at once (`TaskAskSay.ask`, the
`isMessageQueued && shouldDrainQueuedMessageForAsk` branch). The CLI reads the state push with the completion ask
last: `taskCompleted` (`apps/cli/src/agent/events.ts`) fires, `runTask` resolves and print mode exits while the task
goes on with the message. The interactive CLI's reducer likewise set the turn complete (`setComplete`) and a later
message typed there was sent as an answer to a completion nobody waited on. A followup that took a queued message
showed a dialog for the same reason.

## Fix

- The core writes an ask that takes a message queued before it as `isAnswered: true`, the flag an auto-approved ask
  already carries.
- `taskCompleted` ignores an answered completion; the reducer neither ends the turn nor opens a dialog for an answered
  ask (the completion row still shows). The ask dispatcher is untouched: in print mode it still sees auto-approved
  tool asks and prints them.

## Tests

`ask-queued-message-drain.spec.ts` (one setup helper now; a queued message makes the completion ask answered),
`events.test.ts`, `transcript-reducer.test.ts`. Mutation checks: each of the four changed conditions turned a test red.

## Notes

A message that arrives after the completion ask is shown still meets a `-p` run that is exiting: print mode ends at
completion by design.
