# One consecutive mistake per turn - 2026-12-24

**Status:** implemented on `fix/one-mistake-per-turn`.
**Touched:** `src/core/task/Task.ts`, `src/core/task/TaskApiLoop.ts`, `src/core/task/__tests__/Task.spec.ts`

## Symptom

A task stopped to ask the user after one turn with eight rejected `read_file` calls, another after one turn with four
failed `apply_diff` calls. The model had not seen any of the errors yet.

## Cause

Every failing call does `consecutiveMistakeCount++`, and the limit (3) is checked before the next request. Models send
several calls in one turn, so one turn could pass the limit.

## Fix

`Task#consecutiveMistakeCount` is an accessor: its setter keeps the count at most one above the count at the start of
the turn (`mistakesBeforeTurn`), which `TaskApiLoop` records before each request. The tools and guards keep their `++`
and `= 0`.

- **Mixed turn:** order decides, as before. A success sets the count to 0; calls that fail after it make the turn count
  as 1, failures before it are forgotten.
- **Retry of a failed request:** the same turn. Tools run while the answer still streams, so a stream that breaks
  after a failed call would otherwise add one per retry, and the model has not seen those errors either.
- **Turn without a tool call:** one `++`, so one mistake, as before.
- **Background task:** the hint comes after `limit` failing turns and the stop after twice that many.
- **Unchanged:** `lastToolErrorName` (the last failing tool), the per-file counts of `apply_diff` and `edit_file`, the
  repetition detector. Telemetry that sends the count now sends turns.

## Rejected

Clamping to "start + 1" in the loop after the turn. The loop cannot see a success inside the turn: with 2 mistakes
before it, a success followed by three failures ends at 3 and would stop the task, although the count is 1.

## Tests

`Task.spec.ts`, "consecutive mistakes per turn": the real loop and `Task` with scripted requests. Covers many failures
in a turn, a second failing turn, failures before and around a success, a retried request, the ask of a foreground
task and the stop of a background task.

## Not covered

A successful `read_file` does not set the count to 0, as before.
