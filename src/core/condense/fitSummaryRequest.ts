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
 * Makes the messages of a summary request fit the context window of the model that writes the
 * summary. A request that fits is returned as it is. Otherwise messages a sliding-window
 * truncation already hid are left out (regular requests do not carry them either), then tool
 * results are shortened from the oldest on until the request fits.
 *
 * Works on the outgoing copy only: the input messages are never changed.
 *
 * @param fixedText What the request carries besides the messages: system prompt and tool schemas.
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
	const tokensOver = async (candidate: ApiMessage[]) =>
		(await countRawTokens([textBlock(fixedText), ...countableBlocks(candidate, info.preserveReasoning === true)])) -
		allowedTokens

	if ((await tokensOver(messages)) <= 0) {
		return messages
	}

	const visible = withoutTruncated(messages)
	const visibleOver = await tokensOver(visible)

	let fitted = visible
	for (const maxBytes of SHORTENED_RESULT_BYTES) {
		let over = visibleOver
		fitted = []
		for (const message of visible) {
			if (typeof message.content === "string") {
				fitted.push(message)
				continue
			}
			const content: ContentBlock[] = []
			for (const block of message.content) {
				if (over <= 0 || block.type !== "tool_result") {
					content.push(block)
					continue
				}
				const text = toolResultToText(block)
				const shortened = shortenToolResult(text, maxBytes)
				if (shortened === undefined) {
					content.push(block)
					continue
				}
				over -= (await countRawTokens([textBlock(text)])) - (await countRawTokens([textBlock(shortened)]))
				content.push(textBlock(shortened))
			}
			fitted.push({ ...message, content })
		}
		if (over <= 0) {
			break
		}
	}
	return fitted
}
