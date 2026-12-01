import { createHash } from "crypto"
import type { Anthropic } from "@anthropic-ai/sdk"
import type OpenAI from "openai"

import type { ModelInfo, ProviderSettings } from "@tumble-code/types"

import { getModelParams } from "../../api/transform/model-params"
import { claudeThinks, getClaudeThinking } from "../../api/transform/reasoning"

/**
 * What happens to Claude's signed thinking blocks in the history, per model. The model's
 * catalog field `thinkingBlocks` picks the strategy in `thinkingHistoryFor`, for a request that
 * thinks; nothing else looks at the provider or the model id. See
 * ai_plans/archive/2026-11/2026-11-29_claude-thinking-signatures.md.
 *
 * - No field (every model but Claude): the task stores reasoning as plain text, as before,
 *   and a request carries no thinking block (a mode switch away from Claude included).
 * - `signed`: the task stores each response's thinking and redacted_thinking blocks in the
 *   assistant message, and a request sends them back while the history before them is
 *   unchanged. From the first message whose prefix changed (microcompaction, condense,
 *   truncation, a new system prompt or tool list) those blocks and every later one are left
 *   out: the API accepts a history whose thinking ends early, not one with a gap.
 * - `preserved`: stored the same way, but left out of every request for now. These models
 *   check every block against the prefix, and our client-side edits would turn a block into
 *   a 400; sending them is a later step.
 */

export type SignedThinkingBlock = Anthropic.Messages.ThinkingBlockParam | Anthropic.Messages.RedactedThinkingBlockParam

/** A thinking block of a response and the tool call that followed it (none: it came before the text). */
export interface CapturedThinkingBlock {
	block: SignedThinkingBlock
	beforeToolUseId?: string
}

/** A response's thinking blocks and the fingerprint of the request prefix they belong to. */
export interface ResponseThinking {
	blocks: CapturedThinkingBlock[]
	prefix: string
}

/** What a request is made of besides its messages. */
export interface RequestPrefix {
	systemPrompt: string
	tools: OpenAI.Chat.ChatCompletionTool[]
}

/** A request message; an assistant message may carry the fingerprint it was stored with. */
interface RequestMessage {
	role?: string
	content?: unknown
	thinkingPrefix?: string
}

interface ThinkingHistory {
	/**
	 * The messages to send, with no `thinkingPrefix` field left on them, and the fingerprint
	 * the response's thinking blocks are stored with (undefined: the response's blocks are
	 * not kept).
	 */
	prepare<T extends object>(messages: T[], prefix: RequestPrefix): { messages: T[]; thinkingPrefix?: string }
}

function isThinkingBlock(block: { type: string }): boolean {
	return block.type === "thinking" || block.type === "redacted_thinking"
}

function hasThinkingBlocks(message: RequestMessage): boolean {
	return Array.isArray(message.content) && message.content.some(isThinkingBlock)
}

/** The message without its thinking blocks and without the stored fingerprint. */
function withoutThinking<T extends object>(message: T): T {
	const { thinkingPrefix: _stored, ...rest } = message as RequestMessage
	if (!hasThinkingBlocks(rest)) {
		return rest as T
	}
	return { ...rest, content: (rest.content as { type: string }[]).filter((block) => !isThinkingBlock(block)) } as T
}

function withoutFingerprint<T extends object>(message: T): T {
	const { thinkingPrefix: _stored, ...rest } = message as RequestMessage
	return rest as T
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex")
}

/**
 * `result[i]` fingerprints everything a block in `messages[i]` is bound to: the system prompt,
 * the tools (as a set, the API binds them name-sorted) and the messages before it. The last
 * entry covers the whole request, which is what the response's blocks are bound to. Thinking
 * blocks themselves are not part of a prefix, so leaving one out changes no fingerprint.
 */
function prefixFingerprints(messages: object[], { systemPrompt, tools }: RequestPrefix): string[] {
	let current = sha256(JSON.stringify([systemPrompt, tools.map((tool) => JSON.stringify(tool)).sort()]))
	const fingerprints = [current]
	for (const message of messages) {
		current = sha256(current + JSON.stringify(withoutThinking(message)))
		fingerprints.push(current)
	}
	return fingerprints
}

const plainReasoning: ThinkingHistory = {
	prepare: (messages) => ({ messages: messages.map(withoutThinking) }),
}

const replaySigned: ThinkingHistory = {
	prepare(messages, prefix) {
		const fingerprints = prefixFingerprints(messages, prefix)
		let intact = true
		const sent = messages.map((message, index) => {
			if (!hasThinkingBlocks(message)) {
				return withoutFingerprint(message)
			}
			intact &&= (message as RequestMessage).thinkingPrefix === fingerprints[index]
			return intact ? withoutFingerprint(message) : withoutThinking(message)
		})
		return { messages: sent, thinkingPrefix: fingerprints[messages.length] }
	},
}

const preservedThinking: ThinkingHistory = {
	prepare: (messages, prefix) => ({
		messages: messages.map(withoutThinking),
		thinkingPrefix: prefixFingerprints(messages, prefix)[messages.length],
	}),
}

const strategies: Record<NonNullable<ModelInfo["thinkingBlocks"]>, ThinkingHistory> = {
	signed: replaySigned,
	preserved: preservedThinking,
}

/**
 * The strategy for this request. A Claude request that does not think sends no thinking block:
 * outside a tool loop that runs with thinking, earlier turns' blocks may be left out (thinking
 * page, Thinking encryption), and toggling thinking invalidates the prompt cache anyway. The
 * blocks stay in the history, so a later request that thinks sends them again.
 */
export function thinkingHistoryFor(
	{ id, info }: { id: string; info: ModelInfo },
	settings: ProviderSettings,
): ThinkingHistory {
	return info.thinkingBlocks && requestThinks(id, info, settings) ? strategies[info.thinkingBlocks] : plainReasoning
}

/** Decided by the same calls the Claude handlers (Anthropic, Vertex, Bedrock) make for the request. */
function requestThinks(modelId: string, model: ModelInfo, settings: ProviderSettings): boolean {
	const { reasoningBudget } = getModelParams({
		format: "anthropic",
		modelId,
		model,
		settings,
		defaultTemperature: undefined,
	})
	return claudeThinks(model, getClaudeThinking({ model, settings, reasoningBudget }))
}

/**
 * Puts a response's thinking blocks into its assistant content, in response order: the ones
 * that came before the text first, each other one right before the tool call that followed
 * it. A block whose tool call the message no longer has (a duplicate id, a call after
 * new_task) goes last, so no block is lost from the sequence.
 */
export function placeThinkingBlocks(
	content: Anthropic.Messages.ContentBlockParam[],
	captured: CapturedThinkingBlock[],
): Anthropic.Messages.ContentBlockParam[] {
	const blocksBefore = (toolUseId: string | undefined) =>
		captured.filter((entry) => entry.beforeToolUseId === toolUseId).map((entry) => entry.block)
	const placed: Anthropic.Messages.ContentBlockParam[] = [...blocksBefore(undefined)]
	const placedToolUseIds = new Set<string>()
	for (const block of content) {
		if (block.type === "tool_use") {
			placed.push(...blocksBefore(block.id))
			placedToolUseIds.add(block.id)
		}
		placed.push(block)
	}
	placed.push(
		...captured
			.filter((entry) => entry.beforeToolUseId !== undefined && !placedToolUseIds.has(entry.beforeToolUseId))
			.map((entry) => entry.block),
	)
	return placed
}
