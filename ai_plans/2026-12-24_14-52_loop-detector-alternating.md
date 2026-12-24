# Repetition detector: loops that alternate between turns - 2026-12-24

**Status:** implemented on `fix/loop-detector-alternating`. Follows `2026-12-24_14-16_loop-detector-multi-call.md`.
**Touched:** `src/core/tools/ToolRepetitionDetector.ts`, `src/core/assistant-message/steps/toolUseGuards.ts` (error text)

## Symptom

A model that alternates between turns (X, Y, X, Y or X, Y, Z, X, Y, Z), each time with the same results, is never
stopped.

## Cause

A turn was compared only with the turn directly before it, so a turn between two equal ones set the count back to 0.

## Fix

- The detector keeps the last three turns instead of one, and one count per period (1, 2, 3): how many turns in a row
  were identical to the turn one period before them. Period 1 is the rule that existed before.
- A cycle is stopped when count / period reaches the limit. With 3, a cycle of two turns is stopped at turn 8 and one
  of three turns at turn 12, at the call that completes the turn.
- A turn that makes the calls of the turn directly before it can only complete a cycle of period 1. So one call polled
  with alternating results, or a lone MCP call made again, is still not stopped. In X, Y, Y the stop comes at X, one
  turn later.
- The stopped calls are those of the whole cycle, so the second stop of a subagent is recognised at any of its turns.
- The error says "your last turns kept making the same tool calls", which is true for one turn and for a cycle.

## Check on recorded tasks

The old and the new detector, limit 3, were run over the recorded calls and results of 3572 tasks (about 92000 turns),
1347 of them from December. The new one stops no turn more than the old one, so no legitimate work is stopped. With
limit 2 it stops one more: a real loop of three turns (the same download check, 10 turns) that ended by itself just
before the limit of 3.

## Tests

`ToolRepetitionDetector.spec.ts` (periods 2 and 3, four not known, order, changed result, another turn, limit 0,
subagents, MCP, second stop at another turn), `presentAssistantMessage-steps.spec.ts` (error text, one question).

## Not covered

- Cycles of four or more turns.
- A cycle whose output contains a time or a duration: every result is new.
- Waiting in two alternating calls (sleep, then a check that returns the same) is stopped after the same number of
  repeats as waiting in one call.
