import type { Anthropic } from "@anthropic-ai/sdk"

export type ApiStream = AsyncGenerator<ApiStreamChunk>

export type ApiStreamChunk =
	| ApiStreamTextChunk
	| ApiStreamUsageChunk
	| ApiStreamReasoningChunk
	| ApiStreamThinkingBlockChunk
	| ApiStreamGroundingChunk
	| ApiStreamToolCallChunk
	| ApiStreamToolCallStartChunk
	| ApiStreamToolCallDeltaChunk
	| ApiStreamToolCallEndChunk
	| ApiStreamToolCallPartialChunk
	| ApiStreamFinishReasonChunk
	| ApiStreamError

export interface ApiStreamError {
	type: "error"
	error: string
	message: string
}

export interface ApiStreamTextChunk {
	type: "text"
	text: string
}

export interface ApiStreamReasoningChunk {
	type: "reasoning"
	text: string
}

/**
 * A Responses API reasoning item (xAI) as an assistant message stores it: the item exactly as
 * the response returned it, encrypted_content included.
 */
export interface ReasoningItemBlock {
	type: "reasoning_item"
	item: Record<string, unknown>
}

/**
 * One complete reasoning block the model wants back unchanged, so the task can keep it in the
 * assistant message: a Claude thinking or redacted_thinking block (signature included), sent
 * when the block ends, in response order between the text and tool call chunks; or an xAI
 * reasoning item, sent after the stream with the call it came before (`beforeToolUseId`;
 * none: before the text).
 */
export interface ApiStreamThinkingBlockChunk {
	type: "thinking_block"
	block: Anthropic.Messages.ThinkingBlockParam | Anthropic.Messages.RedactedThinkingBlockParam | ReasoningItemBlock
	beforeToolUseId?: string
}

export interface ApiStreamUsageChunk {
	type: "usage"
	inputTokens: number
	outputTokens: number
	cacheWriteTokens?: number
	cacheReadTokens?: number
	reasoningTokens?: number
	totalCost?: number
}

export interface ApiStreamGroundingChunk {
	type: "grounding"
	sources: GroundingSource[]
}

export interface ApiStreamToolCallChunk {
	type: "tool_call"
	id: string
	name: string
	arguments: string
}

export interface ApiStreamToolCallStartChunk {
	type: "tool_call_start"
	id: string
	name: string
}

export interface ApiStreamToolCallDeltaChunk {
	type: "tool_call_delta"
	id: string
	delta: string
}

export interface ApiStreamToolCallEndChunk {
	type: "tool_call_end"
	id: string
}

/**
 * Raw tool call chunk from the API stream.
 * Providers emit this simple format; NativeToolCallParser handles all state management
 * (tracking, buffering, emitting start/delta/end events).
 */
export interface ApiStreamToolCallPartialChunk {
	type: "tool_call_partial"
	index: number
	id?: string
	name?: string
	arguments?: string
}

/**
 * Finish reason chunk from the API stream.
 * Providers yield this instead of calling NativeToolCallParser.processFinishReason directly,
 * so that TaskStreamProcessor can handle it with per-task parser state.
 */
export interface ApiStreamFinishReasonChunk {
	type: "finish_reason"
	finishReason: string
}

export interface GroundingSource {
	title: string
	url: string
	snippet?: string
}
