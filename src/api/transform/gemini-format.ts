import { Anthropic } from "@anthropic-ai/sdk"
import { Content, Part } from "@google/genai"
import { logger } from "../../utils/logging"

export type ThoughtSignatureContentBlock = {
	type: "thoughtSignature"
	thoughtSignature: string
	// The tool_use whose functionCall part carried the signature; absent when another part carried it.
	toolUseId?: string
}

type ReasoningContentBlock = {
	type: "reasoning"
	text: string
}

type ExtendedContentBlockParam = Anthropic.ContentBlockParam | ThoughtSignatureContentBlock | ReasoningContentBlock
type ExtendedAnthropicContent = string | ExtendedContentBlockParam[]

// Google's documented dummy for a functionCall part the API did not generate (history from another model).
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator"

export function convertAnthropicContentToGemini(
	content: ExtendedAnthropicContent,
	options?: { includeThoughtSignatures?: boolean; toolIdToName?: Map<string, string> },
): Part[] {
	const includeThoughtSignatures = options?.includeThoughtSignatures ?? true
	const toolIdToName = options?.toolIdToName

	if (typeof content === "string") {
		return [{ text: content }]
	}

	const signatureBlocks = content.filter((block) => block.type === "thoughtSignature")
	const messageSignature = signatureBlocks.find((block) => !block.toolUseId)?.thoughtSignature
	const toolUseSignatures = new Map(signatureBlocks.map((block) => [block.toolUseId, block.thoughtSignature]))

	const parts = content.flatMap((block): Part | Part[] => {
		switch (block.type) {
			case "thoughtSignature":
				return []
			case "text":
				return { text: block.text }
			case "image":
				if (block.source.type !== "base64") {
					throw new Error("Unsupported image source type")
				}

				return { inlineData: { data: block.source.data, mimeType: block.source.media_type } }
			case "tool_use": {
				// Each call goes back with exactly the signature it arrived with: in a parallel
				// response only the first call has one, and copying it to a sibling is an HTTP 400.
				const thoughtSignature = includeThoughtSignatures ? toolUseSignatures.get(block.id) : undefined
				return {
					functionCall: {
						name: block.name,
						args: block.input as Record<string, unknown>,
					},
					...(thoughtSignature ? { thoughtSignature } : {}),
				}
			}
			case "tool_result": {
				if (!block.content) {
					return []
				}

				// Get tool name from the map (built from tool_use blocks in message history).
				// The map must contain the tool name - if it doesn't, this indicates a bug
				// where the conversation history is incomplete or tool_use blocks are missing.
				const toolName = toolIdToName?.get(block.tool_use_id)
				if (!toolName) {
					throw new Error(
						`Unable to find tool name for tool_use_id "${block.tool_use_id}". ` +
							`This indicates the conversation history is missing the corresponding tool_use block. ` +
							`Available tool IDs: ${Array.from(toolIdToName?.keys() ?? []).join(", ") || "none"}`,
					)
				}

				if (typeof block.content === "string") {
					return {
						functionResponse: { name: toolName, response: { name: toolName, content: block.content } },
					}
				}

				if (!Array.isArray(block.content)) {
					return []
				}

				const textParts: string[] = []
				const imageParts: Part[] = []

				for (const item of block.content) {
					if (item.type === "text") {
						textParts.push(item.text)
					} else if (item.type === "image" && item.source.type === "base64") {
						const { data, media_type } = item.source
						imageParts.push({ inlineData: { data, mimeType: media_type } })
					}
				}

				// Create content text with a note about images if present
				const contentText =
					textParts.join("\n\n") + (imageParts.length > 0 ? "\n\n(See next part for image)" : "")

				// Return function response followed by any images
				return [
					{ functionResponse: { name: toolName, response: { name: toolName, content: contentText } } },
					...imageParts,
				]
			}
			default:
				// Skip unsupported content block types (e.g., "reasoning", "thinking", "redacted_thinking", "document")
				// These are typically metadata from other providers that don't need to be sent to Gemini
				logger.warn(`Skipping unsupported content block type: ${block.type}`)
				return []
		}
	})

	if (!includeThoughtSignatures) {
		return parts
	}

	// Gemini 3 and later reject a turn whose first functionCall part has no signature.
	const firstCall = parts.find((part) => part.functionCall)
	const firstOtherPart = parts.find((part) => !part.functionCall)
	if (firstCall && !firstCall.thoughtSignature) {
		// History saved before signatures were kept per call holds the first call's signature
		// on the message; history from another model has none.
		firstCall.thoughtSignature = messageSignature ?? SKIP_THOUGHT_SIGNATURE_VALIDATOR
	} else if (messageSignature && firstOtherPart) {
		firstOtherPart.thoughtSignature = messageSignature
	} else if (messageSignature && !firstCall) {
		parts.push({ text: "", thoughtSignature: messageSignature })
	}

	return parts
}

export function convertAnthropicMessageToGemini(
	message: Anthropic.Messages.MessageParam,
	options?: { includeThoughtSignatures?: boolean; toolIdToName?: Map<string, string> },
): Content[] {
	const parts = convertAnthropicContentToGemini(message.content, options)

	if (parts.length === 0) {
		return []
	}

	return [
		{
			role: message.role === "assistant" ? "model" : "user",
			parts,
		},
	]
}
