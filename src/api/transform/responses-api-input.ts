import { Anthropic } from "@anthropic-ai/sdk"

import { imageSourceToUrl } from "./image-source"
import type { ReasoningItemBlock } from "./stream"

/**
 * Converts Anthropic-format messages to the OpenAI Responses API input format.
 *
 * Key differences from Chat Completions format:
 * - Content parts use { type: "input_text" } instead of { type: "text" }
 * - Images use { type: "input_image" } instead of { type: "image_url" }
 * - Tool results use { type: "function_call_output", call_id } instead of { role: "tool", tool_call_id }
 * - Tool uses become { type: "function_call", call_id, name, arguments } items
 * - System prompt goes via the `instructions` parameter, not as a message
 *
 * - xAI's own reasoning items (`reasoning_item` blocks, see core/task/thinkingHistory.ts) go
 *   back exactly as the response returned them, in their place in the assistant message.
 * - Standalone encrypted reasoning items ({ type: "reasoning" }) are left out: the task stores
 *   them only from OpenAI Native or Codex turns, the ciphertext is OpenAI's and xAI cannot
 *   decrypt it. The request builder already leaves them out for xAI; this guard keeps a direct
 *   caller from failing (DEF-C46).
 *
 * @param messages - Array of Anthropic MessageParam objects
 * @returns Array of Responses API input items
 */
export function convertToResponsesApiInput(messages: Anthropic.Messages.MessageParam[]): any[] {
	const input: any[] = []

	for (const message of messages) {
		if ((message as { type?: string }).type === "reasoning") {
			continue
		}

		if (typeof message.content === "string") {
			if (message.role === "assistant") {
				// Assistant messages use output_text in the Responses API format
				input.push({
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: message.content }],
				})
			} else {
				input.push({
					role: message.role,
					content: [{ type: "input_text", text: message.content }],
				})
			}
			continue
		}

		if (message.role === "assistant") {
			for (const part of message.content as (Anthropic.Messages.ContentBlockParam | ReasoningItemBlock)[]) {
				switch (part.type) {
					case "reasoning_item":
						input.push(part.item)
						break
					case "text":
						input.push({
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: part.text }],
						})
						break
					case "tool_use":
						input.push({
							type: "function_call",
							call_id: part.id,
							name: part.name,
							arguments: typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {}),
						})
						break
					case "thinking":
						// Include reasoning if it has content
						if (part.thinking && part.thinking.trim().length > 0) {
							input.push({
								type: "message",
								role: "assistant",
								content: [{ type: "output_text", text: `[Thinking] ${part.thinking}` }],
							})
						}
						break
				}
			}
		} else {
			// User messages
			const contentParts: any[] = []
			const pendingToolResultImages: any[] = []
			for (const part of message.content) {
				switch (part.type) {
					case "text":
						if (pendingToolResultImages.length > 0) {
							contentParts.push(...pendingToolResultImages)
							pendingToolResultImages.length = 0
						}
						contentParts.push({ type: "input_text", text: part.text })
						break
					case "image":
						if (pendingToolResultImages.length > 0) {
							contentParts.push(...pendingToolResultImages)
							pendingToolResultImages.length = 0
						}
						contentParts.push({
							type: "input_image",
							detail: "auto",
							image_url: imageSourceToUrl(part.source),
						})
						break
					case "tool_result": {
						// Flush any pending user content before the tool result
						if (contentParts.length > 0) {
							input.push({ role: "user", content: [...contentParts] })
							contentParts.length = 0
						}
						// Convert tool result content; keep images for the follow-up user message
						let output: string
						if (typeof part.content === "string") {
							output = part.content || "(empty)"
						} else if (Array.isArray(part.content)) {
							const textParts: string[] = []
							for (const c of part.content) {
								if (c.type === "text") {
									textParts.push(c.text)
								} else if (c.type === "image") {
									pendingToolResultImages.push({
										type: "input_image",
										detail: "auto",
										image_url: imageSourceToUrl(c.source),
									})
									textParts.push("(see following user message for image)")
								}
							}
							output = textParts.join("\n") || "(empty)"
						} else {
							output = "(empty)"
						}
						input.push({
							type: "function_call_output",
							call_id: part.tool_use_id,
							output,
						})
						break
					}
				}
			}
			if (pendingToolResultImages.length > 0) {
				contentParts.push(...pendingToolResultImages)
			}
			// Flush remaining user content
			if (contentParts.length > 0) {
				input.push({ role: "user", content: contentParts })
			}
		}
	}

	return input
}
