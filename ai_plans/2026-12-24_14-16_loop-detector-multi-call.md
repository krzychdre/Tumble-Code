# Repetition detector: loops of several tool calls - 2026-12-24

**Status:** implemented on `fix/loop-detector-multi-call`.
**Touched:** `src/core/tools/ToolRepetitionDetector.ts`, `src/core/assistant-message/{presentAssistantMessage,toolCallbacks}.ts`,
`src/core/assistant-message/steps/toolUseGuards.ts`, `src/core/task/TaskApiLoop.ts` (one line)

## Symptom

A task made the same three `read_file` calls in 151 turns in a row. The order inside the turn changed sometimes, the
results never did. Nobody was asked and nothing stopped it.

## Cause

`ToolRepetitionDetector.check` compared a call only with the call directly before it. In A, B, C, A, B, C no call
follows itself, so the count went back to 0 on every call.

## Fix

- The detector also keeps the calls of the current and the previous turn, each with its result. `TaskApiLoop` marks
  the start of a turn with `startTurn()`. Requests without calls are skipped.
- A turn of two or more different calls repeats the previous one when the set of calls and every result are equal.
  The limit is the one of a single call: with 3, the fourth turn is stopped.
- Calls run while the answer streams, so the whole turn is not known before its last call. The stop comes at the call
  that completes the set. The calls before it have run and have their results; if one of them returned something new,
  the turn is not stopped.
- A stop clears both counts, so one turn asks once. The hint and `repeatedTrip` work on the set of stopped calls; for a
  single call that is a set of one.
- `wait_for_subagents` clears the turn: a turn with it never counts.
- MCP calls (`mcp_tool_use`) are part of the turn, otherwise two turns that differ only in an MCP call would look equal.
  A single repeated MCP call is still not counted.
- The error for a stopped turn says that the call was not run, names the tools and says what to call next. It has no
  example call, because the calls were valid.

## Tests

`ToolRepetitionDetector.spec.ts` (order, duplicates, changed results, other sets, limit 0, subagents, MCP, second stop),
`presentAssistantMessage-steps.spec.ts` (one question, a result for every call, hint then stop in a subagent),
`TaskApiLoop.cycle-state-snapshot.spec.ts` (a request starts a turn).

## Not covered

- Loops with a period of two or more turns (A, B then C, D then A, B).
- After three equal turns of A, B, a turn A, B, C is stopped at B: that C follows is not known yet.
