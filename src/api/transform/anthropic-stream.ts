import type { Anthropic } from "@anthropic-ai/sdk"

import type { ModelInfo } from "@tumble-code/types"

import { calculateApiCost } from "@tumble-code/core/browser"
import type { ApiStream } from "./stream"

/**
 * Turns a streamed Anthropic Messages response into ApiStream chunks. Shared
 * by every handler that speaks the Anthropic protocol (Anthropic, MiniMax,
 * Anthropic on Vertex) so the event mapping and the cost live in one place.
 *
 * Usage chunks pass input and cache counts from `message_start` and emit only
 * the incremental `outputTokens` delta for each `message_delta` (so summing
 * usage chunks never double-counts the provisional `message_start` count or
 * prior deltas). When any token was reported, a last usage chunk carries the
 * total cost priced with `costInfo`. Because `message_delta` `output_tokens`
 * is cumulative for the whole response, the running total advances with
 * `Math.max` so a missing or zero value never lowers the count or produces a
 * negative delta.
 *
 * Each thinking block also goes out whole as a `thinking_block` chunk when it
 * ends (its text and the signature from signature_delta), and each
 * redacted_thinking block when it starts, so the task can pass them back.
 *
 * Not mapped today: the stop reason. Tool call completion is left to
 * NativeToolCallParser, which receives the raw tool_call_partial chunks.
 */
export async function* processAnthropicStream(
	stream: AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>,
	costInfo: ModelInfo,
): ApiStream {
	let inputTokens = 0
	let outputTokens = 0
	let cacheWriteTokens = 0
	let cacheReadTokens = 0
	// The thinking blocks still streaming, by content block index.
	const thinkingBlocks = new Map<number, Anthropic.Messages.ThinkingBlockParam>()

	for await (const chunk of stream) {
		switch (chunk.type) {
			case "message_start": {
				const usage = chunk.message.usage
				const input = usage.input_tokens || 0
				const output = usage.output_tokens || 0

				yield {
					type: "usage",
					inputTokens: input,
					outputTokens: output,
					cacheWriteTokens: usage.cache_creation_input_tokens || undefined,
					cacheReadTokens: usage.cache_read_input_tokens || undefined,
				}

				inputTokens += input
				outputTokens += output
				cacheWriteTokens += usage.cache_creation_input_tokens || 0
				cacheReadTokens += usage.cache_read_input_tokens || 0
				break
			}
			case "message_delta": {
				const nextOutputTokens = Math.max(outputTokens, chunk.usage.output_tokens || 0)
				const deltaOutputTokens = nextOutputTokens - outputTokens
				outputTokens = nextOutputTokens

				yield { type: "usage", inputTokens: 0, outputTokens: deltaOutputTokens }
				break
			}
			case "content_block_start":
				switch (chunk.content_block.type) {
					case "thinking":
						// Several blocks of one kind are joined with a line break.
						if (chunk.index > 0) {
							yield { type: "reasoning", text: "\n" }
						}
						yield { type: "reasoning", text: chunk.content_block.thinking ?? "" }
						thinkingBlocks.set(chunk.index, {
							type: "thinking",
							thinking: chunk.content_block.thinking ?? "",
							signature: chunk.content_block.signature ?? "",
						})
						break
					case "redacted_thinking":
						yield {
							type: "thinking_block",
							block: { type: "redacted_thinking", data: chunk.content_block.data },
						}
						break
					case "text":
						if (chunk.index > 0) {
							yield { type: "text", text: "\n" }
						}
						yield { type: "text", text: chunk.content_block.text }
						break
					case "tool_use":
						// The first partial carries the id and the name.
						yield {
							type: "tool_call_partial",
							index: chunk.index,
							id: chunk.content_block.id,
							name: chunk.content_block.name,
							arguments: undefined,
						}
						break
				}
				break
			case "content_block_delta":
				switch (chunk.delta.type) {
					case "thinking_delta": {
						yield { type: "reasoning", text: chunk.delta.thinking }
						const block = thinkingBlocks.get(chunk.index)
						if (block) {
							block.thinking += chunk.delta.thinking
						}
						break
					}
					case "signature_delta": {
						const block = thinkingBlocks.get(chunk.index)
						if (block) {
							block.signature += chunk.delta.signature
						}
						break
					}
					case "text_delta":
						yield { type: "text", text: chunk.delta.text }
						break
					case "input_json_delta":
						// Later partials carry the arguments as they stream in.
						yield {
							type: "tool_call_partial",
							index: chunk.index,
							id: undefined,
							name: undefined,
							arguments: chunk.delta.partial_json,
						}
						break
				}
				break
			case "content_block_stop": {
				const block = thinkingBlocks.get(chunk.index)
				if (block) {
					thinkingBlocks.delete(chunk.index)
					yield { type: "thinking_block", block }
				}
				break
			}
		}
	}

	if (inputTokens > 0 || outputTokens > 0 || cacheWriteTokens > 0 || cacheReadTokens > 0) {
		const { totalCost } = calculateApiCost("anthropic", costInfo, {
			inputTokens,
			outputTokens,
			cacheWriteTokens,
			cacheReadTokens,
		})

		yield { type: "usage", inputTokens: 0, outputTokens: 0, totalCost }
	}
}

/**
 * Prompt caching for the Anthropic protocol: marks the last content block of
 * the last two user messages with `cache_control` (a string content becomes
 * one text block). The last user message is cached for the next request; the
 * one before it tells the server where the cached prefix of this request
 * ends. Returns new message objects and never mutates its input.
 *
 * Anthropic on Vertex uses its own placement (`caching/vertex.ts`: only text
 * blocks are marked).
 */
export function addAnthropicCacheControl(
	messages: Anthropic.Messages.MessageParam[],
	cacheControl: Anthropic.Messages.CacheControlEphemeral = { type: "ephemeral" },
): Anthropic.Messages.MessageParam[] {
	const userMsgIndices = messages.reduce(
		(acc, msg, index) => (msg.role === "user" ? [...acc, index] : acc),
		[] as number[],
	)

	const lastUserMsgIndex = userMsgIndices[userMsgIndices.length - 1] ?? -1
	const secondLastUserMsgIndex = userMsgIndices[userMsgIndices.length - 2] ?? -1

	return messages.map((message, index) => {
		if (message.role !== "user" || (index !== lastUserMsgIndex && index !== secondLastUserMsgIndex)) {
			return message
		}

		return {
			...message,
			content:
				typeof message.content === "string"
					? [{ type: "text", text: message.content, cache_control: cacheControl }]
					: message.content.map((content, contentIndex) =>
							contentIndex === message.content.length - 1
								? { ...content, cache_control: cacheControl }
								: content,
						),
		}
	})
}
