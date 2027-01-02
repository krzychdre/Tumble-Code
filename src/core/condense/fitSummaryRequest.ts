import { Anthropic } from "@anthropic-ai/sdk"

import { getModelMaxOutputTokens } from "@tumble-code/core/browser"
import { PRUNE_CONDENSE_DEFAULTS } from "@tumble-code/types"

import type { ApiHandler } from "../../api"
import { countTokensPerBlock } from "../../utils/countTokens"
import { buildSpillPreview } from "../artifacts/spillPolicy"
import { allowedContextTokens } from "../context-management/contextAllowance"
import type { ApiMessage } from "../task-persistence/apiMessages"
import { withoutTruncated } from "./historyView"
import { toolResultToText, transformMessagesForCondensing } from "./toolBlocksToText"

type ContentBlock = Anthropic.Messages.ContentBlockParam

export const SHORTENED_RESULT_NOTICE =
	'[This tool output was too long for this request. Only its beginning and its end are shown; "..." marks the part left out.]'

/** Bytes a shortened tool result keeps. The smaller size is used only when the larger one is not enough. */
const SHORTENED_RESULT_BYTES = [
	PRUNE_CONDENSE_DEFAULTS.DEFAULT_TOOL_RESULT_BUDGET,
	PRUNE_CONDENSE_DEFAULTS.MIN_TOOL_RESULT_BUDGET,
]

/**
 * Tokens of text, WITHOUT the 1.5 safety factor of `ApiHandler.countTokens`. The plain count is
 * within about 5% of what GLM and Qwen servers report, and the allowance already holds a 10% buffer.
 * With the factor, a request at two thirds of the window would be cut for nothing.
 */
async function countRawTokens(blocks: ContentBlock[]): Promise<number> {
	return (await countTokensPerBlock(blocks)).reduce((sum, count) => sum + count, 0)
}

const textBlock = (text: string): ContentBlock => ({ type: "text", text })

/** The blocks of the request as the tokenizer can count them. */
function countableBlocks(messages: ApiMessage[], sendsReasoning: boolean): ContentBlock[] {
	return transformMessagesForCondensing(messages).flatMap(({ content }) => {
		if (typeof content === "string") {
			return [textBlock(content)]
		}
		return content.map((block) => {
			// Stored reasoning is not an Anthropic block, so the tokenizer would count it as 0.
			const { type, text } = block as { type: string; text?: string }
			return type === "reasoning" ? textBlock(sendsReasoning ? (text ?? "") : "") : block
		})
	})
}

/** The tool result as text with its middle left out, or undefined when that would not make it shorter. */
function shortenToolResult(text: string, maxBytes: number): string | undefined {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) {
		return undefined
	}
	const { PREVIEW_HEAD_LINES, PREVIEW_TAIL_LINES } = PRUNE_CONDENSE_DEFAULTS
	const { body } = buildSpillPreview(text, PREVIEW_HEAD_LINES, PREVIEW_TAIL_LINES, maxBytes)
	const shortened = `${SHORTENED_RESULT_NOTICE}\n${body}`
	return shortened.length < text.length ? shortened : undefined
}

/**
 * Truncates plain text to fit within `maxTokens` roughly proportionally, falling back
 * to a simple character slice when needed. Always returns a strictly shorter string
 * when `text` is non-empty and `targetRatio < 1`.
 */
function truncateTextProportionally(text: string, currentTokens: number, targetTokens: number): string {
	const notice = "\n... (truncated)"
	if (targetTokens <= 0 || text.length <= notice.length + 1) {
		return ""
	}
	const ratio = Math.max(0.05, Math.min(0.95, targetTokens / Math.max(1, currentTokens)))
	const keepChars = Math.max(0, Math.floor(text.length * ratio) - notice.length)
	if (keepChars <= 0) {
		return ""
	}
	return text.slice(0, keepChars) + notice
}

/**
 * Makes the messages of a summary request fit the context window of the model that writes the
 * summary. A request that fits is returned as it is. Otherwise messages a sliding-window
 * truncation already hid are left out (regular requests do not carry them either), then tool
 * results are shortened from the oldest on until the request fits (reusing the fitted copy
 * across passes and batching token counts). If the request is still over budget, oldest
 * non-summary messages are dropped (preserving the final condense instruction message), and
 * finally any remaining oversized text blocks are truncated.
 *
 * Works on the outgoing copy only: the input messages are never changed.
 *
 * @param fixedText What the request carries besides the messages: system prompt and any fixed instructions.
 */
export async function fitSummaryRequest(
	messages: ApiMessage[],
	apiHandler: ApiHandler,
	fixedText: string,
): Promise<ApiMessage[]> {
	const { id, info } = apiHandler.getModel()
	const allowedTokens = allowedContextTokens(
		info.contextWindow,
		getModelMaxOutputTokens({ modelId: id, model: info }),
	)
	// A non-positive budget indicates an unconfigured/mocked window that cannot fit anything;
	// leave the request intact rather than wiping the entire history and instructions.
	if (allowedTokens <= 0) {
		return messages
	}
	const sendsReasoning = info.preserveReasoning === true
	const tokensOver = async (candidate: ApiMessage[]) =>
		(await countRawTokens([textBlock(fixedText), ...countableBlocks(candidate, sendsReasoning)])) - allowedTokens

	if ((await tokensOver(messages)) <= 0) {
		return messages
	}

	let fitted = withoutTruncated(messages)
	let over = await tokensOver(fitted)
	if (over <= 0) {
		return fitted
	}

	// Track tool results shortened in an earlier pass so later passes can re-shorten
	// them cleanly from their original text without losing them or double-wrapping the notice.
	const shortenedState = new Map<string, { originalText: string; currentText: string }>()

	for (const maxBytes of SHORTENED_RESULT_BYTES) {
		if (over <= 0) {
			break
		}

		const candidates: Array<{
			key: string
			msgIdx: number
			blockIdx: number
			currentText: string
			originalText: string
			shortenedText: string
		}> = []

		for (let msgIdx = 0; msgIdx < fitted.length; msgIdx++) {
			const message = fitted[msgIdx]
			if (typeof message.content === "string") {
				continue
			}
			for (let blockIdx = 0; blockIdx < message.content.length; blockIdx++) {
				const block = message.content[blockIdx]
				const key = `${msgIdx}:${blockIdx}`
				const prev = shortenedState.get(key)
				if (!prev && block.type !== "tool_result") {
					continue
				}
				const originalText = prev
					? prev.originalText
					: toolResultToText(block as Anthropic.Messages.ToolResultBlockParam)
				const currentText = prev ? prev.currentText : originalText
				const shortenedText = shortenToolResult(originalText, maxBytes)
				if (shortenedText === undefined || shortenedText.length >= currentText.length) {
					continue
				}
				candidates.push({ key, msgIdx, blockIdx, currentText, originalText, shortenedText })
			}
		}

		if (candidates.length === 0) {
			continue
		}

		const blocksToCount: ContentBlock[] = []
		for (const candidate of candidates) {
			blocksToCount.push(textBlock(candidate.currentText), textBlock(candidate.shortenedText))
		}
		const counts = await countTokensPerBlock(blocksToCount)

		const nextFitted = [...fitted]
		const clonedContents = new Map<number, ContentBlock[]>()
		for (let i = 0; i < candidates.length && over > 0; i++) {
			const candidate = candidates[i]
			const saved = counts[i * 2] - counts[i * 2 + 1]
			if (saved <= 0) {
				continue
			}
			let content = clonedContents.get(candidate.msgIdx)
			if (!content) {
				content = [...(nextFitted[candidate.msgIdx].content as ContentBlock[])]
				clonedContents.set(candidate.msgIdx, content)
				nextFitted[candidate.msgIdx] = { ...nextFitted[candidate.msgIdx], content }
			}
			content[candidate.blockIdx] = textBlock(candidate.shortenedText)
			shortenedState.set(candidate.key, {
				originalText: candidate.originalText,
				currentText: candidate.shortenedText,
			})
			over -= saved
		}
		fitted = nextFitted
	}

	if (over <= 0) {
		return fitted
	}

	// Fallback 1: drop oldest non-summary messages (always keep the final message,
	// which carries the condense instructions).
	if (fitted.length > 1) {
		const droppableIndices: number[] = []
		for (let i = 0; i < fitted.length - 1; i++) {
			if (!fitted[i].isSummary) {
				droppableIndices.push(i)
			}
		}
		if (droppableIndices.length > 0) {
			const msgCounts = await Promise.all(
				droppableIndices.map((idx) => countRawTokens(countableBlocks([fitted[idx]], sendsReasoning))),
			)
			const dropped = new Set<number>()
			for (let i = 0; i < droppableIndices.length && over > 0; i++) {
				dropped.add(droppableIndices[i])
				over -= msgCounts[i]
			}
			if (dropped.size > 0) {
				fitted = fitted.filter((_, idx) => !dropped.has(idx))
			}
		}
	}

	if (over <= 0) {
		return fitted
	}

	// Fallback 2: truncate oversized text blocks (starting from oldest messages) until under budget.
	// Never truncate the final message, which carries the condense instructions.
	const lastMessageIdx = fitted.length - 1
	const textRefs: Array<{ msgIdx: number; blockIdx: number | null; text: string }> = []
	for (let msgIdx = 0; msgIdx < lastMessageIdx; msgIdx++) {
		const message = fitted[msgIdx]
		if (typeof message.content === "string") {
			if (message.content.length > 0) {
				textRefs.push({ msgIdx, blockIdx: null, text: message.content })
			}
			continue
		}
		for (let blockIdx = 0; blockIdx < message.content.length; blockIdx++) {
			const block = message.content[blockIdx]
			if (block.type === "text" && block.text.length > 0) {
				textRefs.push({ msgIdx, blockIdx, text: block.text })
			}
		}
	}

	if (textRefs.length > 0) {
		const counts = await countTokensPerBlock(textRefs.map((ref) => textBlock(ref.text)))
		const nextFitted = [...fitted]
		const clonedContents = new Map<number, ContentBlock[]>()
		for (let i = 0; i < textRefs.length && over > 0; i++) {
			const ref = textRefs[i]
			const currentTokens = counts[i]
			if (currentTokens <= 0) {
				continue
			}
			const targetTokens = Math.max(0, currentTokens - over)
			const truncated = truncateTextProportionally(ref.text, currentTokens, targetTokens)
			const newTokens = truncated ? await countRawTokens([textBlock(truncated)]) : 0
			if (ref.blockIdx === null) {
				nextFitted[ref.msgIdx] = { ...nextFitted[ref.msgIdx], content: truncated }
			} else {
				let content = clonedContents.get(ref.msgIdx)
				if (!content) {
					content = [...(nextFitted[ref.msgIdx].content as ContentBlock[])]
					clonedContents.set(ref.msgIdx, content)
					nextFitted[ref.msgIdx] = { ...nextFitted[ref.msgIdx], content }
				}
				content[ref.blockIdx] = textBlock(truncated)
			}
			over -= currentTokens - newTokens
		}
		fitted = nextFitted
	}

	return fitted
}
