import * as os from "os"
import { Anthropic } from "@anthropic-ai/sdk"

import {
	effectiveVerbosity,
	type ModelInfo,
	type ReasoningEffortExtended,
	type VerbosityLevel,
} from "@tumble-code/types"

import { Package } from "../../../shared/package"
import type { ApiHandlerCreateMessageMetadata } from "../../index"
import { isStrictTool, toStrictSchema } from "../../transform/strict-json-schema"
import { sanitizeOpenAiCallId } from "../../../utils/tool-id"
import { imageSourceToUrl } from "../../transform/image-source"

/** The User-Agent OpenAI Native and Codex send, for request tracking on OpenAI's side. */
export function responsesApiUserAgent(): string {
	return `roo-code/${Package.version} (${os.platform()} ${os.release()}; ${os.arch()}) node/${process.version.slice(1)}`
}

/**
 * One tool in the Responses API shape: the Chat Completions `function` wrapper is
 * flattened into the item.
 */
export interface ResponsesApiTool {
	type: "function"
	name: string
	description?: string
	parameters?: any
	strict?: boolean
}

/**
 * Converts the Chat Completions tool list of the request metadata to the Responses API
 * shape. A tool for which `isStrictTool` holds (the profile's `strictTools` is on, not
 * an MCP tool) is sent strict: every property required, additionalProperties: false,
 * `null` kept in union types. Every other tool keeps its own schema and is sent with
 * `strict: false`, as on Chat Completions: the schema rules apply to strict mode only.
 */
export function toResponsesApiTools(
	tools: ApiHandlerCreateMessageMetadata["tools"],
	profile: { strictTools?: boolean },
): ResponsesApiTool[] {
	return (tools ?? [])
		.filter((tool) => tool.type === "function")
		.map((tool) => {
			const strict = isStrictTool(profile, tool.function.name)
			return {
				type: "function",
				name: tool.function.name,
				description: tool.function.description,
				parameters: strict ? toStrictSchema(tool.function.parameters) : tool.function.parameters,
				strict,
			}
		})
}

/**
 * Converts the conversation to the Responses API input list (OpenAI Native and Codex).
 *
 * The system prompt is not part of it: `buildResponsesApiRequestBody` places it. Encrypted
 * reasoning items of earlier turns (`type: "reasoning"`) are passed through as they are, tool results become `function_call_output` items and
 * tool uses `function_call` items, both after the message they came with. Call ids are
 * sanitized to the 64 characters OpenAI accepts.
 */
export function toResponsesApiInput(messages: Anthropic.Messages.MessageParam[]): any[] {
	const formattedInput: any[] = []

	for (const message of messages) {
		// Stored reasoning items travel in the history next to Anthropic messages.
		if ((message as { type?: unknown }).type === "reasoning") {
			formattedInput.push(message)
			continue
		}

		if (message.role === "user") {
			const content: any[] = []
			const toolResults: any[] = []
			const toolResultImages: any[] = []

			if (typeof message.content === "string") {
				content.push({ type: "input_text", text: message.content })
			} else if (Array.isArray(message.content)) {
				for (const block of message.content) {
					if (block.type === "text") {
						content.push({ type: "input_text", text: block.text })
					} else if (block.type === "image") {
						const image = block as Anthropic.Messages.ImageBlockParam
						const imageUrl = imageSourceToUrl(image.source)
						content.push({ type: "input_image", image_url: imageUrl })
					} else if (block.type === "tool_result") {
						let result: string
						if (typeof block.content === "string") {
							result = block.content
						} else if (Array.isArray(block.content)) {
							const textParts: string[] = []
							let hasImage = false
							for (const c of block.content) {
								if (c.type === "text") {
									textParts.push(c.text)
								} else if (c.type === "image") {
									hasImage = true
									toolResultImages.push({
										type: "input_image",
										image_url: imageSourceToUrl(c.source),
									})
									textParts.push("(see following user message for image)")
								}
							}
							result = textParts.join(hasImage ? "\n" : "")
						} else {
							result = ""
						}
						toolResults.push({
							type: "function_call_output",
							call_id: sanitizeOpenAiCallId(block.tool_use_id),
							output: result,
						})
					}
				}
			}

			if (content.length > 0) {
				formattedInput.push({ role: "user", content })
			}
			if (toolResults.length > 0) {
				formattedInput.push(...toolResults)
			}
			if (toolResultImages.length > 0) {
				formattedInput.push({ role: "user", content: toolResultImages })
			}
		} else if (message.role === "assistant") {
			const content: any[] = []
			const toolCalls: any[] = []

			if (typeof message.content === "string") {
				content.push({ type: "output_text", text: message.content })
			} else if (Array.isArray(message.content)) {
				for (const block of message.content) {
					if (block.type === "text") {
						content.push({ type: "output_text", text: block.text })
					} else if (block.type === "tool_use") {
						toolCalls.push({
							type: "function_call",
							call_id: sanitizeOpenAiCallId(block.id),
							name: block.name,
							arguments: JSON.stringify(block.input),
						})
					}
				}
			}

			if (content.length > 0) {
				formattedInput.push({ role: "assistant", content })
			}
			if (toolCalls.length > 0) {
				formattedInput.push(...toolCalls)
			}
		}
	}

	return formattedInput
}

export interface ResponsesApiRequestBodyParams {
	modelId: string
	/** For `systemPromptAsDeveloperMessage`. */
	info: ModelInfo
	input: any[]
	systemPrompt: string
	/** Undefined: no reasoning block and no encrypted reasoning in the answer. */
	reasoningEffort: ReasoningEffortExtended | undefined
	/** Ask for a reasoning summary (only sent together with an effort). */
	reasoningSummary: boolean
	/**
	 * Ask for `reasoning.encrypted_content` in `include` (only together with an effort). The Codex
	 * backend needs it; OpenAI returns encrypted reasoning for a `store: false` request by default.
	 */
	includeEncryptedReasoning: boolean
	/**
	 * Handler-specific fields (sampling, limits, tiers). They are placed
	 * between the reasoning block and the tools, so the key order of the body stays the
	 * one each handler sent before the shared builder existed.
	 */
	settings?: Record<string, unknown>
	metadata?: ApiHandlerCreateMessageMetadata
	/** The handler's own settings (`this.options`), for `strictTools` and `reasoningModePro`. */
	profile: { strictTools?: boolean; reasoningModePro?: boolean }
}

/** Pro reasoning mode: the profile turned it on and the model takes it. */
export function usesReasoningModePro(info: ModelInfo, profile: { reasoningModePro?: boolean }): boolean {
	return profile.reasoningModePro === true && info.supportsReasoningModePro === true
}

/**
 * The `reasoning` field of a Responses API request: the effort, and a summary and the pro mode
 * only together with an effort. Without an effort the object is empty, so spreading it changes
 * nothing.
 */
export function responsesApiReasoning(
	reasoningEffort: ReasoningEffortExtended | undefined,
	reasoningSummary: boolean,
	proMode: boolean,
): Record<string, any> {
	if (!reasoningEffort) {
		return {}
	}

	return {
		reasoning: {
			effort: reasoningEffort,
			...(proMode ? { mode: "pro" as const } : {}),
			...(reasoningSummary ? { summary: "auto" as const } : {}),
		},
	}
}

/** `text.verbosity` for a model that takes it (see `effectiveVerbosity`); empty otherwise. */
export function responsesApiVerbosity(
	info: ModelInfo,
	verbosity: VerbosityLevel | undefined,
): { text?: { verbosity: VerbosityLevel } } {
	return info.supportsVerbosity === true ? { text: { verbosity: effectiveVerbosity(info, verbosity) } } : {}
}

/**
 * The streaming request body shared by OpenAI Native and Codex: stateless (`store: false`,
 * earlier reasoning comes back as encrypted items), the tools in the Responses API shape and
 * parallel tool calls on unless the task turns them off.
 *
 * A model with `systemPromptAsDeveloperMessage` gets the system prompt as the first `developer`
 * message of `input` (none when it is empty, as in the Codex CLI) and no `instructions`; every
 * other model gets it in `instructions`.
 */
export function buildResponsesApiRequestBody(params: ResponsesApiRequestBodyParams): Record<string, any> {
	const asDeveloperMessage = params.info.systemPromptAsDeveloperMessage === true
	const developerMessages =
		asDeveloperMessage && params.systemPrompt
			? [{ role: "developer", content: [{ type: "input_text", text: params.systemPrompt }] }]
			: []

	return {
		model: params.modelId,
		input: [...developerMessages, ...params.input],
		stream: true,
		store: false,
		...(asDeveloperMessage ? {} : { instructions: params.systemPrompt }),
		...(params.includeEncryptedReasoning && params.reasoningEffort
			? { include: ["reasoning.encrypted_content"] }
			: {}),
		...responsesApiReasoning(
			params.reasoningEffort,
			params.reasoningSummary,
			usesReasoningModePro(params.info, params.profile),
		),
		...params.settings,
		tools: toResponsesApiTools(params.metadata?.tools, params.profile),
		tool_choice: params.metadata?.tool_choice,
		parallel_tool_calls: params.metadata?.parallelToolCalls ?? true,
	}
}
