# Claude thinking signatures in tool loops - 2026-11-29

**Status:** branch 1 done (`feat/claude-thinking-signatures`); branch 2 in the section "Branch 2" below
(`feat/claude-server-tool-clearing`, stacked on branch 1).
**Related plans:** `ai_plans/2026-11-29_provider-audit-anthropic-google.md` (row "thinking block round trip" and the
open decision "Claude thinking signatures in tool loops"), `ai_plans/2026-11-25_08-20_prompt-cache-overview.md`.

## Problem

`processAnthropicStream` (Anthropic, Anthropic on Vertex, MiniMax) skipped `signature_delta` and `redacted_thinking`,
and the Bedrock stream kept no signature either. No Claude handler had `getThoughtSignature`, so the branch of
`TaskMessageLog.processAssistantMessage` that stored a `thinking` block for the Anthropic protocol never ran: Claude's
reasoning was stored as one plain `{ type: "reasoning" }` block, which every request to Claude drops. One block per
message could not represent interleaved thinking, progress updates or redacted thinking anyway. In a tool loop Claude
therefore never got its own reasoning back.

## What the vendor documents

Fetched 2026-11-29 from platform.claude.com (`build-with-claude/thinking.md`, `preserved-thinking.md`,
`preserved-thinking/prefix-checks.md`) and docs.aws.amazon.com (Bedrock API reference).

Passing blocks back (thinking, "Preserving thinking blocks"):

> - **Required:** within a tool-use turn, pass thinking blocks back.
> - **Recommended:** across turns, pass everything back.
> - **Allowed:** outside tool use, omit prior turns' thinking, but not a block between two that you keep.

> Within the latest assistant message, the sequence of consecutive `thinking` blocks must match what the model
> generated in the original request: you can't rearrange, edit, or partially drop them. This includes
> [`redacted_thinking` blocks]

> When streaming responses, the signature arrives as a `signature_delta` inside a `content_block_delta` event just
> before the `content_block_stop` event.

> `signature` values are compatible across platforms: a value generated on one platform works on another.

> If your code filters content blocks by type (for example, `block.type == "thinking"`) when round-tripping
> responses with tool use, also include `redacted_thinking` blocks.

Progress updates (thinking, "Progress updates between tool calls"): on Fable 5.2, Mythos 5.2, Fable 5.1, Mythos 5.1,
Opus 5.5, Sonnet 5.5 and Fable 5 "Each one comes back as its own `thinking` block with its own `signature` ... It sits
immediately before the `tool_use` or `server_tool_use` block it introduces." So one response can hold several thinking
blocks between its text and tool calls, and their places matter.

Which models check the prefix (preserved-thinking, prefix-checks):

> The models with preserved thinking are Claude Fable 5.2, Claude Mythos 5.2, Claude Fable 5.1, Claude Mythos 5.1,
> Claude Opus 5.5, Claude Sonnet 5.5, and Claude Haiku 5.5.

> If your code changes `system`, `tools`, or an earlier message, every thinking block that already follows the change
> fails the prefix check. Then the request can get a 400 error.

> On the Claude API, other models, such as Claude Opus 5, don't run it, and it doesn't cover their blocks.

> So you can leave out the oldest, the newest, or all of them, but not one in between.

> A change can be as small as one word of a tool description. Changing, inserting, moving, or deleting an earlier
> message counts, whatever its role. So does changing text before a thinking block in its own message.

Result table (prefix-checks): 400 error on Fable 5.2, Mythos 5.2, Mythos 5.1; "Possible 400 error" on Fable 5.1, Opus
5.5, Sonnet 5.5, Haiku 5.5. The beta `thinking-binding-controls-2026-08-01` adds
`thinking.block_binding.prefix_mismatch_behavior` (`"error"` or `"drop_block"`) and `input_transformations`; "The
setting acts on the one request that carries it."

Model switches (preserved-thinking, "Switch models and back" and "Earlier models"):

> Change `model` and keep sending the whole conversation. A thinking block that the new model or account can't use
> never causes an error. The API drops it for that request and doesn't bill it, and Claude answers without that
> reasoning.

> Every Claude model reads blocks from Claude Opus 4.8, Claude Sonnet 5, Claude Haiku 4.5, and earlier Claude Opus,
> Claude Sonnet, and Claude Haiku models.

> A turn from another provider's model goes at the end, as `text` and `tool_use` content. Claude's earlier thinking
> stays valid.

Bedrock Converse (API_runtime_ReasoningContentBlockDelta, API_runtime_ReasoningContentBlock): the delta is a union of
`text`, `signature` ("If you pass a reasoning block back to the API in a multi-turn conversation, include the text and
its signature unmodified") and `redactedContent` ("Type: Base64-encoded binary data object").

Premise check: the brief listed "Fable, Mythos" among the preserved models. The docs list Fable 5.1, 5.2 and Mythos
5.1, 5.2 only; Fable 5 and Mythos 5 are not preserved (they read and write ordinary signed blocks), and the catalog
follows the docs.

## Design

The provider and model differences live in one catalog field and one strategy table; no code on this path looks at the
provider name or the model id.

- **Catalog field** `ModelInfo.thinkingBlocks` (`packages/types/src/model.ts`): `"signed"` or `"preserved"`, set on
  every record of `claudeModels` (`packages/types/src/providers/claude.ts`), so the Anthropic, Vertex and Bedrock
  tables, which spread those records, carry it. No field: not a Claude model.
- **Stream mapping**: a new chunk `{ type: "thinking_block", block }` (`src/api/transform/stream.ts`, replacing the
  unused `thinking_complete` chunk and the unused `signature` on reasoning chunks). `processAnthropicStream` collects
  each thinking block's text and signature by content block index and yields the block at `content_block_stop`; a
  `redacted_thinking` block is yielded when it starts. `processBedrockStream` does the same from `reasoningContent`
  deltas and `contentBlockStop` (`BedrockThinkingBlocks`), keeping redacted bytes base64-encoded; reasoning without a
  signature (models other than Claude) yields no block.
- **Strategy** `src/core/task/thinkingHistory.ts`, chosen by `thinkingHistoryFor(info)`:

| `thinkingBlocks` | Strategy            | Stored in the assistant message            | Sent back                                                       |
| ---------------- | ------------------- | ------------------------------------------ | --------------------------------------------------------------- |
| none             | `plainReasoning`    | the reasoning as a plain `reasoning` block | no thinking block (a Claude turn before a mode switch included) |
| `signed`         | `replaySigned`      | each thinking and redacted block, in place | every block whose prefix is unchanged, up to the first change   |
| `preserved`      | `preservedThinking` | the same                                   | none, as before (sending them is the later step)                |

- **Prefix fingerprint**: a strategy that keeps blocks returns, for each request, a SHA-256 chain over the system
  prompt, the tools (as a sorted set, the API binds them name-sorted and a reorder is not a change) and each request
  message without its thinking blocks (thinking is not part of a prefix). The response's blocks are stored with the
  chain's last value (`ApiMessage.thinkingPrefix`). On a later request `replaySigned` recomputes the chain over the
  outgoing copy and keeps a message's blocks only while its stored fingerprint matches; from the first mismatch on,
  that message's blocks and every later one are left out (a trailing run, which the API accepts). This covers every
  edit at once without naming them: microcompaction and reasoning trims (send-time strip), condense (the summary
  replaces earlier messages, the kept tail's prefix changes), truncation, a mode switch (new system prompt and tools),
  MCP or `tools_load` changes, rule-file edits, image removal for a model without images, resume edits. The preserved
  strategy fingerprints too, so after a switch from Opus 5.5 to Opus 4.8 the earlier blocks still match and go out
  (the API drops what Opus 4.8 cannot read) instead of cutting off Opus 4.8's own later blocks.
- **Places in the message**: `TaskStreamProcessor` records each kept block with the tool call that followed it (a
  block followed by text goes before the text, the only place our merged text block allows);
  `placeThinkingBlocks` puts them back before their tool_use, and a block whose call the message lost (dedup,
  calls after `new_task`) at the end, so no block goes missing from the sequence.
- **Data flow**: `ApiRequestBuilder.buildRequestMessages({ systemPrompt, tools })` applies the strategy (TaskApiLoop
  now builds the messages after the tools) and returns `thinkingPrefix`; TaskApiLoop stores it on the task
  (`requestThinkingPrefix`); `TaskStreamProcessor` keeps `thinking_block` chunks only when it is set and passes
  `{ blocks, prefix }` through `AssistantMessageAssembler` to `TaskMessageLog.addToApiConversationHistory`.
- **Folded**: the `isAnthropicProtocol` branch of `processAssistantMessage` (dead: no Anthropic-protocol handler had
  `getThoughtSignature`) and `buildThinkingBlock` are gone; the Gemini thought signature block no longer needs the
  protocol check because only the Gemini handler has `getThoughtSignature`.
- **Other request paths**: the condense request is a different conversation, so `convertToolBlocksToText` leaves
  thinking blocks out (on a preserved model a changed system prompt would make them a 400). The Bedrock converter maps
  `thinking` to `reasoningContent.reasoningText { text, signature }` and `redacted_thinking` to `redactedContent`
  bytes; the Anthropic and Vertex filter already let both types through.
- **MiniMax**: it shares `processAnthropicStream`, so its stream now yields `thinking_block` chunks, but its catalog
  has no `thinkingBlocks` field: nothing changes for it (plain reasoning with `preserveReasoning`, as before).

## Mid-task switches

- Claude to another provider: `plainReasoning` strips every stored block; the Claude turns stay `text` and `tool_use`.
- Another provider back to Claude, or between Claude models: blocks go out unchanged; the API drops what the model
  cannot read (quoted above). Different system prompts per mode make the fingerprints differ, so older blocks are left
  out after a mode switch, which the API accepts.
- Between platforms (Anthropic, Vertex, Bedrock): signatures are compatible across platforms. Not verified: whether a
  redacted block's bytes from Bedrock, base64-encoded, equal the `data` string the Anthropic API returns; a switch from
  Bedrock to Anthropic with a redacted block in the history could get a 400.

## Tests

- `api/transform/__tests__/anthropic-stream.spec.ts`: signature deltas end up in the thinking block yielded at its
  stop; a redacted block passes on whole. The two pinned chunk lists (`anthropic-protocol-characterization.spec.ts`,
  `anthropic-sdk-wire.spec.ts`, the latter through the real SDK SSE parser) carry the two new chunks.
- `api/providers/bedrock/__tests__/stream.spec.ts`: text plus signature deltas become one block at contentBlockStop,
  redacted bytes base64, unsigned reasoning yields none. `bedrock-converse-format.spec.ts`: both block types map back.
- `core/task/__tests__/TaskStreamProcessor.thinking-blocks.spec.ts`: places and fingerprint handed to the history;
  nothing kept without a fingerprint.
- `core/task/__tests__/thinkingHistory.spec.ts`: the real `TaskMessageLog` and `ApiRequestBuilder` on catalog model
  infos: stored order and round trip; a microcompacted tool result drops the blocks at and after it and keeps the
  earlier ones; another system prompt or tool set drops all, a reordered tool list keeps all; preserved stores but
  sends none; preserved to signed sends both; to a non-Claude model sends none and stores plain reasoning; orphan
  placement.
- `core/condense/__tests__/index.spec.ts`: the condense transform leaves thinking out.
- Mutations (each restored, each turned at least one test red): the fingerprint comparison forced true (3 red); the
  tool sort removed (1); `preserved` mapped to the replay strategy (1); the preserved fingerprint removed (2); blocks
  placed first instead of in place (1); `signature_delta` ignored (1); Bedrock unsigned reasoning kept (1); the
  condense thinking filter disabled (1); the text placement in the stream processor removed (1); the Bedrock signature
  left out of `reasoningText` (1).

## Later step (not in this branch)

Sending blocks back on preserved models: measure first (telemetry of how often our own edits would invalidate them),
then send with `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` under
`thinking-binding-controls-2026-08-01`. Two gaps to close before that: the assembler rebuilds the text (several text
blocks merged, aliases in tool names, `nativeArgs` as input), and "changing text before a thinking block in its own
message" counts as a change; and the fingerprint compares JSON text while the API compares parsed JSON, so our check
can only be stricter than the API's.
