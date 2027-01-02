import * as crypto from "crypto"

import { Anthropic } from "@anthropic-ai/sdk"
import { AssistantMessage } from "@mistralai/mistralai/models/components/assistantmessage"
import { SystemMessage } from "@mistralai/mistralai/models/components/systemmessage"
import { ToolMessage } from "@mistralai/mistralai/models/components/toolmessage"
import { UserMessage } from "@mistralai/mistralai/models/components/usermessage"

import { imageSourceToUrl } from "./image-source"
import { splitAssistantContent, splitUserContent } from "./split-content"

/**
 * Normalizes a tool call ID to be compatible with Mistral's strict ID requirements.
 * Mistral requires tool call IDs to be:
 * - Only alphanumeric characters (a-z, A-Z, 0-9)
 * - Exactly 9 characters in length
 *
 * Valid 9-character alphanumeric IDs are preserved unchanged. Short purely alphanumeric
 * IDs are padded with zeros to reach 9 characters. Longer IDs or IDs containing
 * non-alphanumeric characters are hashed deterministically to 9 hex characters so
 * shared prefixes (e.g., `ollama-tool-*`, `toolu_bdrk_*`, `search_files-0` vs
 * `search_files-1`) never collide.
 *
 * @param id - The original tool call ID (e.g., "call_5019f900a247472bacde0b82" or "toolu_123")
 * @returns A normalized 9-character alphanumeric ID compatible with Mistral
 */
export function normalizeMistralToolCallId(id: string): string {
	// Valid 9-character alphanumeric IDs (such as Mistral's own) pass through unchanged.
	if (/^[a-zA-Z0-9]{9}$/.test(id)) {
		return id
	}

	// Empty ID falls back to a fixed 9-character alphanumeric placeholder.
	if (id.length === 0) {
		return "000000000"
	}

	// Short purely alphanumeric IDs are padded with zeros to reach 9 characters.
	if (/^[a-zA-Z0-9]{1,8}$/.test(id)) {
		return id.padEnd(9, "0")
	}

	// Longer IDs or IDs requiring character stripping can collide under prefix truncation
	// or sanitization, so hash deterministically to a 9-character alphanumeric ID.
	return crypto.createHash("sha256").update(id).digest("hex").slice(0, 9)
}

// ApiRequestBuilder keeps a `{ type: "reasoning", text }` block in assistant content for
// models with preserveReasoning; Anthropic's block union does not list it.
function storedReasoningText(content: Anthropic.Messages.ContentBlockParam[]): string {
	return (content as Array<{ type: string; text?: unknown }>)
		.filter((block) => block.type === "reasoning" && typeof block.text === "string")
		.map((block) => block.text)
		.join("")
}

export type MistralMessage =
	| (SystemMessage & { role: "system" })
	| (UserMessage & { role: "user" })
	| (AssistantMessage & { role: "assistant" })
	| (ToolMessage & { role: "tool" })

// Type for Mistral tool calls in assistant messages
type MistralToolCallMessage = {
	id: string
	type: "function"
	function: {
		name: string
		arguments: string
	}
}

export function convertToMistralMessages(anthropicMessages: Anthropic.Messages.MessageParam[]): MistralMessage[] {
	const mistralMessages: MistralMessage[] = []

	for (const anthropicMessage of anthropicMessages) {
		if (typeof anthropicMessage.content === "string") {
			mistralMessages.push({
				role: anthropicMessage.role,
				content: anthropicMessage.content,
			})
		} else {
			if (anthropicMessage.role === "user") {
				const { nonToolMessages, toolMessages } = splitUserContent(anthropicMessage.content)

				// If there are tool results, handle them
				// Mistral's message order is strict: user → assistant → tool → assistant
				// We CANNOT put user messages after tool messages
				if (toolMessages.length > 0) {
					// Convert tool_result blocks to Mistral tool messages
					for (const toolResult of toolMessages) {
						let resultContent: string
						if (typeof toolResult.content === "string") {
							resultContent = toolResult.content
						} else if (Array.isArray(toolResult.content)) {
							// Extract text from content blocks
							resultContent = toolResult.content
								.filter((block): block is Anthropic.TextBlockParam => block.type === "text")
								.map((block) => block.text)
								.join("\n")
						} else {
							resultContent = ""
						}

						mistralMessages.push({
							role: "tool",
							toolCallId: normalizeMistralToolCallId(toolResult.tool_use_id),
							content: resultContent,
						} as ToolMessage & { role: "tool" })
					}
					// Note: We intentionally skip any non-tool user content when there are tool results
					// because Mistral doesn't allow user messages after tool messages
				} else if (nonToolMessages.length > 0) {
					// Only add user content if there are NO tool results
					mistralMessages.push({
						role: "user",
						content: nonToolMessages.map((part) => {
							if (part.type === "image") {
								return {
									type: "image_url",
									imageUrl: {
										url: imageSourceToUrl(part.source),
									},
								}
							}
							return { type: "text", text: part.text }
						}),
					})
				}
			} else if (anthropicMessage.role === "assistant") {
				const { nonToolMessages, toolMessages } = splitAssistantContent(anthropicMessage.content)

				let text: string | undefined
				if (nonToolMessages.length > 0) {
					text = nonToolMessages
						.map((part) => {
							if (part.type === "image") {
								return "" // impossible as the assistant cannot send images
							}
							return part.text
						})
						.join("\n")
				}

				// Stored reasoning goes back as a ThinkChunk: Mistral asks for the full
				// assistant message, thinking included, in later turns.
				const reasoning = storedReasoningText(anthropicMessage.content)
				const content: AssistantMessage["content"] = reasoning
					? [
							{ type: "thinking", thinking: [{ type: "text", text: reasoning }] },
							...(text ? [{ type: "text" as const, text }] : []),
						]
					: text

				// Convert tool_use blocks to Mistral toolCalls format
				let toolCalls: MistralToolCallMessage[] | undefined
				if (toolMessages.length > 0) {
					toolCalls = toolMessages.map((toolUse) => ({
						id: normalizeMistralToolCallId(toolUse.id),
						type: "function" as const,
						function: {
							name: toolUse.name,
							arguments:
								typeof toolUse.input === "string" ? toolUse.input : JSON.stringify(toolUse.input),
						},
					}))
				}

				// Mistral requires either content or toolCalls to be non-empty
				// If we have toolCalls but no content, we need to handle this properly
				const assistantMessage: AssistantMessage & { role: "assistant" } = {
					role: "assistant",
					content,
				}

				if (toolCalls && toolCalls.length > 0) {
					;(
						assistantMessage as AssistantMessage & {
							role: "assistant"
							toolCalls?: MistralToolCallMessage[]
						}
					).toolCalls = toolCalls
				}

				mistralMessages.push(assistantMessage)
			}
		}
	}

	return mistralMessages
}
