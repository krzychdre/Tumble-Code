# The summary request fits the context window

Status: done on `fix/condense-request-size`.

Touched: `src/core/condense/{fitSummaryRequest,summarize,historyView}.ts`,
`src/core/context-management/{contextAllowance,index,microcompact,reasoningTrim}.ts`,
`src/core/task/TaskContextManager.ts`, their specs.

## Symptom

The request that asks for a conversation summary was larger than the model's context window. The server answered
400 and the history was truncated with no summary.

## Cause

`summarizeConversation` sent the stored history, which is larger than what regular requests send:

1. Old tool results that microcompaction clears and old reasoning it trims were all present (1,278,125 tokens
   against a 1,048,576 window, while regular requests had about 889k).
2. Messages hidden by an earlier sliding-window truncation were present too. After one failed summary they were
   about half of the next summary request, so the failure repeated.
3. Nothing checked the size. One turn that read two huge files could not fit whatever was cleared.

## Fix

- `summarizeConversation` takes `clearedIds` and applies `applyMicrocompactCleared` and `applyReasoningTrims` to the
  request copy. The automatic caller passes this pass's selection (it already contains the carried-over ids), the
  manual one passes `microcompactedIds`.
- `fitSummaryRequest` compares the request (messages, summary prompt, tool schemas) with the allowance of the model
  that writes the summary. Over it: first leave out the truncation-hidden messages, then shorten tool results from the
  oldest on with `buildSpillPreview` and a plain notice, to 4 KB each, or to 1 KB each when 4 KB is not enough.
- Allowance: `allowedContextTokens` (window, minus 10%, minus the model's output), the same formula that decides
  whether a regular request fits. It moved to `contextAllowance.ts` so both use one copy.
- Scale: plain tiktoken counts, without the 1.5 factor of `countTokens`. On the recorded tasks the plain count was
  within about 5% of what the servers reported; with the factor, a request at two thirds of the window would be cut.
- Stored messages, the kept tail and the state ledger still use the full history. No retries.

## Tests

`summaryRequest.spec.ts` (clears and trims, no cut when it fits, oldest first, newest-turn giants, 1 KB step, hidden
messages, tool schemas, reasoning), one case each for the automatic and the manual caller.

## Not covered

- A history whose plain text, tool call arguments and reasoning alone exceed the window still fails as before: only
  tool results are shortened.
- When the condense profile fails and the main model takes over, it gets the request sized for the condense profile.
- The output reserve comes from the model's catalog entry; a custom output limit of the condense profile is not known.
