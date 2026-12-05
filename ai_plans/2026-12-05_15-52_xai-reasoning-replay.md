# xAI reasoning replay and prompt_cache_key - 2026-12-05

**Status:** done, branch `fix/xai-reasoning-replay` (worktree `/tmp/roo-wt-xai-1205`), stacked on
`chore/provider-model-refresh-2026-12-05` at c50d89a8d.
**Related plans:** `ai_plans/2026-12-05_14-00_provider-model-refresh.md` (owner decision: a separate branch for the
xAI reasoning replay), `ai_plans/archive/2026-11/2026-11-29_claude-thinking-signatures.md` (the strategy table this
branch extends).
**Touched:** `packages/types/src/model.ts`, `packages/types/src/providers/xai.ts`, `src/api/providers/xai.ts`,
`src/api/providers/responses-api/core.ts`, `src/api/transform/stream.ts`, `src/api/transform/responses-api-input.ts`,
`src/core/task/thinkingHistory.ts`, `src/core/task/TaskStreamProcessor.ts`, `src/core/task/TaskMessageLog.ts`
(comment), `src/core/task-persistence/apiMessages.ts` (comment), `src/core/condense/toolBlocksToText.ts`, tests.

## Problem

1. The xAI handler asked the Responses API for `include: ["reasoning.encrypted_content"]` with `store: false`, but no
   reasoning item ever went back: `ResponsesApiCore.getEncryptedContent` exists, yet `XAIHandler` did not expose it,
   so `TaskMessageLog` stored xAI's reasoning as plain text, which every xAI request drops, and
   `convertToResponsesApiInput` skipped standalone reasoning items on purpose (DEF-C46: those are OpenAI's ciphertext).
2. xAI requests sent no `prompt_cache_key`.

## What the vendor documents

Fetched 2026-12-05 from docs.grok.com (`.md` versions).

`developers/advanced-api-usage/troubleshooting-reasoning.md`:

> Grok reasoning models think before they answer or call a tool, and they work best when each later request gives
> that reasoning back. When a multi-turn or tool-calling integration loses it, nothing fails: the API returns `200`,
> and results can get worse.

> To fix it, keep every item of each response's `output` array exactly as it arrived and append all of them, in
> order, to the history, then add your tool results. When you stream, take the items from the final
> `response.completed` or `response.incomplete` event

> To confirm the fix, log the `input` of a follow-up request and check that it holds every `reasoning` item of the
> earlier responses, each in its original place.

> A follow-up fails with `400` and `Could not decrypt the provided encrypted_content`. Something between the response
> and the next request shortened or rewrote the item [...] To fix it, store and send every reasoning item unchanged

> Encrypted reasoning [...] came from another team's API key, so the API may ignore them.

The same page's agent skill shows the stateless follow-up with `"model": "<same model>"` and `"tools": [<same tools>]`,
and says "Real items carry more fields than shown here. Send all of them back."

Across turns, not only inside a tool loop: the page's Chat Completions example replays a reasoning item before an
assistant `message` and a later user turn, and `developers/advanced-api-usage/prompt-caching/multi-turn.md` says:

> For reasoning models, the reasoning of earlier turns is part of the cached prefix. [...] When a follow-up request
> loses a turn's reasoning, the cache can match only up to that turn.

`developers/model-capabilities/text/reasoning.md`: "`grok-4.7` returns `encrypted_content` on every response"; earlier
models "return it only when you ask"; reasoning cannot be disabled on grok-4.7, 4.6 and 4.5, and `"none"` turns it
off on grok-4.3 only. No page mentions a prefix check like Claude's preserved thinking, nor a replay across models.

`developers/model-capabilities/text/streaming.md`: "`response.completed` ends the stream and carries the complete
response". The REST reference example (`rest-api-reference/inference/responses.md`) lists a reasoning item after the
message, so the order in `output` is not fixed.

Prompt cache key, `developers/grok-4-7.md`:

> We highly recommend setting a `prompt_cache_key` (Responses API; `x-grok-conv-id` header on Chat Completions). It
> routes a conversation's requests to the same server, making cache hits reliable; without it you often pay full
> input price on a cache-cold server.

## Fix

The replay is a third strategy of the existing table in `src/core/task/thinkingHistory.ts` (the one that stores and
replays Claude's signed thinking blocks), chosen by catalog data; no task code names a provider.

- **Catalog**: `ModelInfo.thinkingBlocks` gains `"reasoningItems"`, set on every xAI id that reasons (grok-4.7, 4.6,
  4.5, 4.3, grok-4.20-0309-reasoning, grok-4.20-multi-agent-0309, the retired ids served by grok-4.3 at low effort,
  grok-3-mini). The non-reasoning ids (grok-4.20-0309-non-reasoning and the retired ids served with effort none) have
  no field and behave exactly as before.
- **Stream**: after the event loop `XAIHandler` yields one `thinking_block` chunk per `reasoning` item of the final
  response (`ResponsesApiCore.getResponseOutput()`), the block being `{ type: "reasoning_item", item }` with the item
  untouched. The chunk carries `beforeToolUseId`: the `call_id` of the first non-reasoning item after it when that is a
  `function_call`, else none (before the text). `TaskStreamProcessor` places such a chunk directly; a chunk without it
  keeps the stream-order placement Claude's blocks use.
- **Storage**: unchanged path. `TaskMessageLog` puts the blocks in place (`placeThinkingBlocks`) and stores the
  binding in the existing `thinkingPrefix` field: here the model id, not a prefix fingerprint.
- **Replay**: strategy `replayReasoningItems(modelId)` sends the blocks of the messages bound to this request's model
  id and strips every other kept block. No prefix check: microcompaction, condense, a new system prompt or tool list
  keep the items (xAI documents none, and an item must only be unchanged). `convertToResponsesApiInput` turns a
  `reasoning_item` block into its item, so the input reads `[..., reasoning, function_call, function_call_output]`.
- **Switches**: the block type `reasoning_item` is a kept block for every strategy, so `plainReasoning` (any model
  without the field), the Claude strategies and `replayReasoningItems` for another xAI model all strip it. Claude's
  `replaySigned` counts only Claude's own blocks in its run of intact messages, so an xAI turn between two Claude turns
  cuts off none of Claude's later blocks. The OpenAI encrypted item path (`buildCleanConversationHistory`,
  `roundTripsEncryptedReasoning`) is untouched: OpenAI ciphertext still never reaches xAI, and xAI's never reaches
  OpenAI (different block type, stripped by the strategy).
- **Condense**: `convertToolBlocksToText` leaves `reasoning_item` out like Claude's thinking blocks (the summary request
  is another conversation and may go to another profile).
- **Cache key**: `prompt_cache_key: metadata.taskId`, as the Mistral handler sends `promptCacheKey`.

## Tests

- `src/api/providers/__tests__/xai.spec.ts`: the chunks for an output `[rs_1, message, rs_2, rs_3, c1, c2, rs_4]`
  (rs_2 and rs_3 before c1, rs_1 and rs_4 before the text); the request body for a stored history: the item unchanged
  between the text and its `function_call`, and `prompt_cache_key`.
- `src/core/task/__tests__/thinkingHistory.spec.ts` (real `TaskMessageLog` and `ApiRequestBuilder`, catalog infos):
  stored in place and bound to the model id; all sent back after a microcompacted result and a new system prompt;
  none to grok-4.3, Claude or Gemini and all again after the switch back; Claude, xAI, Claude keeps both Claude turns'
  blocks; a non-reasoning id stores plain reasoning.
- `src/core/task/__tests__/TaskStreamProcessor.thinking-blocks.spec.ts`: a block sent after the stream goes before
  the call it names (sanitized id), one without a call before the text.
- `src/core/condense/__tests__/index.spec.ts`: the condense transform leaves `reasoning_item` out.
- `src/api/providers/__tests__/responses-api-characterization.spec.ts`: xAI's chunk list still equals OpenAI Native's
  without the new `thinking_block` chunks; the four xAI request body snapshots gain `prompt_cache_key`.
- Mutations, each restored, each turned the named spec red: no item chunks yielded (xai, 1); next item instead of next
  non-reasoning item (xai, 1); no `prompt_cache_key` (xai, 1); `reasoning_item` not converted (xai, 1); explicit
  placement ignored (stream processor, 1); model binding replaced by "any binding" (thinkingHistory, 1); Claude's run
  ended by xAI blocks (thinkingHistory, 1); `reasoning_item` not a kept block (thinkingHistory, 4); xAI mapped to
  `replaySigned` (thinkingHistory, 4); condense keeps items (condense, 1); grok-4.7 without the catalog field
  (thinkingHistory, 4).

## Open items

- **Replay across xAI models** (grok-4.7 items to grok-4.3 after a profile switch): undocumented, so the items are
  bound to the model id and a switch sends none. Owner decision whether to relax this once verified on the API.
- **Only reasoning items are kept verbatim.** The `message` and `function_call` items are rebuilt from our own
  records (no `id`, no `status`), and grok-4.7's encrypted server-side tool outputs are not kept (we send no
  server-side tools). The docs ask for every output item; whether the rebuilt items cost quality is unverified.
- **A trailing reasoning item** (nothing after it in `output`, as in the REST reference example) is placed before the
  text, because a stored assistant message has its text first.
- **grok-4.20-multi-agent-0309**: the docs say its encrypted sub-agent state preserves multi-turn context, but not
  which item type carries it; only `reasoning` items are kept.
- **Effort none on grok-4.3 mid-task**: earlier grok-4.3 items are still sent; whether a request without reasoning
  minds them is undocumented.
- **Other teams' keys**: a profile switch to another xAI team's key sends items that "the API may ignore" (HTTP 200).
- Not verified against the live API (no xAI key in use here): that `response.completed` carries the items with
  `encrypted_content` in the stream as the docs say.
