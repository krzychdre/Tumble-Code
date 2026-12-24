# A successful read_file resets the mistake count - 2026-12-24

**Status:** implemented on `fix/read-resets-mistakes`.
**Touched:** `src/core/tools/ReadFileTool.ts`, `src/core/task/TaskApiLoop.ts` (comment), `Task.spec.ts`,
`readFileTool.spec.ts`

## Symptom

Unrelated failures in turns separated only by successful reads added up to the mistake limit and stopped the task.

## Cause

`read_file` never set `consecutiveMistakeCount` to 0, unlike the other tools. Not a decision: the reset was there
until the multi-file rewrite (9ba0cd5c7a, 2025-05-31) dropped it together with the code around it.

## Fix

A call that read every file sets the count to 0, unless the last recorded failure (`lastToolErrorName`) is of a tool of
the `edit` group (`TOOL_GROUPS.edit`, opt-in tools included). The error of a failed edit tells the model to read the
file again, so with a plain reset "edit fails, read, edit fails, read" would never reach the limit. A call with a
failed, blocked or denied file changes nothing. One place serves the normal, compact and legacy formats; foreground and
background tasks use the same count.

## Tests

- `readFileTool.spec.ts`: reset or not by last failure, in both profiles; legacy calls with a blocked or missing file;
  a denied read.
- `Task.spec.ts`: the real tool in the real loop, for other failures and for failed edits; a background task stuck on
  an edit is stopped.

## Not covered

- Only the last failure is looked at: a different failure between the failed edit and the read lets the read reset.
- `list_files`, `search_files` and the other tools reset after a failed edit too, as before.
- Other failing tools alternated with successful reads no longer reach the limit, as with `list_files` before. Exact
  repeats are the repetition detector's job.
