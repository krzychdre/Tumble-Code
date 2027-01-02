import { Anthropic } from "@anthropic-ai/sdk"
import { Mistral } from "@mistralai/mistralai"
import OpenAI from "openai"

import type { UsageInfo } from "@mistralai/mistralai/models/components/usageinfo"

import {
	type ReasoningEffortExtended,
	mistralDefaultModelId,
	MISTRAL_DEFAULT_TEMPERATURE,
	ApiProviderError,
	providerModelDefinitions,
	resolveCatalogModel,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import { convertToMistralMessages } from "../transform/mistral-format"
import { getModelParams } from "../transform/model-params"
import { ApiStream } from "../transform/stream"

import { BaseProvider } from "./base-provider"
import { handleProviderError } from "./utils/error-handler"
import { createRequestAbortController } from "./utils/request-abort"
import type {
	CompletionResult,
	CompletionUsage,
	SingleCompletionHandler,
	ApiHandlerCreateMessageMetadata,
} from "../index"
import { openAiCacheTokens } from "./utils/completion-usage"

// Type helper to handle thinking chunks from Mistral API
// The SDK includes ThinkChunk but TypeScript has trouble with the discriminated union
type ContentChunkWithThinking = {
	type: string
	text?: string
	thinking?: Array<{ type: string; text?: string }>
}

// Type for Mistral tool calls in stream delta
type MistralToolCall = {
	index?: number
	id?: string
	type?: string
	function?: {
		name?: string
		arguments?: string
	}
}

type MistralToolChoice =
	| "auto"
	| "any"
	| "none"
	| {
			type: "function"
			function: {
				name: string
			}
	  }

// The SDK camel-cases the usage fields it knows and passes `prompt_tokens_details`
// (where the cached prompt tokens are) through as sent.
function mistralUsage(usage: UsageInfo): CompletionUsage {
	const { cacheReadTokens } = openAiCacheTokens(usage as Parameters<typeof openAiCacheTokens>[0])
	return {
		inputTokens: usage.promptTokens || 0,
		outputTokens: usage.completionTokens || 0,
		...(cacheReadTokens ? { cacheReadTokens } : {}),
	}
}

// Type for Mistral tool definition - matches Mistral SDK Tool type
type MistralTool = {
	type: "function"
	function: {
		name: string
		description?: string
		parameters: Record<string, unknown>
	}
}

export class MistralHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	private client: Mistral
	private readonly providerName = "Mistral"

	constructor(options: ApiHandlerOptions) {
		super()

		if (!options.mistralApiKey) {
			throw new Error("Mistral API key is required")
		}

		// Set default model ID if not provided.
		const apiModelId = options.apiModelId || mistralDefaultModelId
		this.options = { ...options, apiModelId }

		this.client = new Mistral({
			serverURL: apiModelId.startsWith("codestral-")
				? this.options.mistralCodestralUrl || "https://codestral.mistral.ai"
				: "https://api.mistral.ai",
			apiKey: this.options.mistralApiKey,
			timeoutMs: this.timeoutMs,
		})
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const settings = this.requestSettings()
		const { model } = settings

		const convertedTools = this.convertToolsForMistral(metadata?.tools ?? [])
		const includeTools = convertedTools.length > 0 && metadata?.tool_choice !== "none"
		const toolChoice = includeTools ? this.convertToolChoiceForMistral(metadata?.tool_choice) : undefined

		const requestOptions: {
			model: string
			messages: ReturnType<typeof convertToMistralMessages>
			maxTokens: number | undefined
			temperature: number | undefined
			tools?: MistralTool[]
			toolChoice?: MistralToolChoice
			parallelToolCalls: boolean
			reasoningEffort: ReasoningEffortExtended | undefined
			promptCacheKey: string | undefined
		} = {
			...settings,
			messages: [{ role: "system", content: systemPrompt }, ...convertToMistralMessages(messages)],
			...(includeTools ? { tools: convertedTools, ...(toolChoice ? { toolChoice } : {}) } : {}),
			parallelToolCalls: metadata?.parallelToolCalls ?? true,
			// Raises the chance that the task's shared prefix is served from the cache.
			promptCacheKey: metadata?.taskId,
		}

		const { controller: timeoutController, cleanup: cleanupTimeoutAbort } = createRequestAbortController(
			metadata?.signal,
		)
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			timeoutController.abort(
				new DOMException(`Mistral request timed out after ${this.timeoutMs}ms`, "TimeoutError"),
			)
		}, this.timeoutMs)

		let response
		try {
			// Chain metadata.signal with this.timeoutMs: @mistralai/mistralai@3.5 skips
			// conf.timeoutMs whenever fetchOptions.signal is provided.
			response = await this.client.chat.stream(requestOptions, {
				fetchOptions: { signal: timeoutController.signal },
			})
		} catch (error) {
			cleanupTimeoutAbort()
			const effectiveError = timedOut
				? Object.assign(new Error(`Mistral request timed out after ${this.timeoutMs}ms`), {
						name: "TimeoutError",
					})
				: error
			const errorMessage = effectiveError instanceof Error ? effectiveError.message : String(effectiveError)
			const apiError = new ApiProviderError(errorMessage, this.providerName, model, "createMessage")
			TelemetryService.instance.captureException(apiError)
			throw handleProviderError(effectiveError, this.providerName)
		} finally {
			clearTimeout(timer)
		}

		// Keep only the last usage: some servers repeat the cumulative usage
		// in every event, and TaskStreamProcessor adds usage chunks together,
		// so yielding each one would bill the request once per event (DEF-C12).
		let lastUsage: UsageInfo | undefined

		try {
			for await (const event of response) {
				const choice = event.data.choices[0]
				const delta = choice?.delta

				if (delta?.content) {
					if (typeof delta.content === "string") {
						// Handle string content as text
						yield { type: "text", text: delta.content }
					} else if (Array.isArray(delta.content)) {
						// Handle array of content chunks
						// The SDK types ThinkChunk (type "thinking"); unknown chunk types are skipped
						for (const chunk of delta.content as ContentChunkWithThinking[]) {
							if (chunk.type === "thinking" && chunk.thinking) {
								// Handle thinking content as reasoning chunks
								// ThinkChunk has a 'thinking' property that contains an array of text/reference chunks
								for (const thinkingPart of chunk.thinking) {
									if (thinkingPart.type === "text" && thinkingPart.text) {
										yield { type: "reasoning", text: thinkingPart.text }
									}
								}
							} else if (chunk.type === "text" && chunk.text) {
								// Handle text content normally
								yield { type: "text", text: chunk.text }
							}
						}
					}
				}

				// Handle tool calls in stream
				// Mistral SDK provides tool_calls in delta similar to OpenAI format
				const toolCalls = (delta as { toolCalls?: MistralToolCall[] })?.toolCalls
				if (toolCalls) {
					for (let i = 0; i < toolCalls.length; i++) {
						const toolCall = toolCalls[i]
						yield {
							type: "tool_call_partial",
							index: toolCall.index ?? i,
							id: toolCall.id,
							name: toolCall.function?.name,
							arguments: toolCall.function?.arguments,
						}
					}
				}

				if (choice?.finishReason) {
					yield { type: "finish_reason", finishReason: choice.finishReason }
				}

				if (event.data.usage) {
					lastUsage = event.data.usage
				}
			}
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			const apiError = new ApiProviderError(errorMessage, this.providerName, model, "createMessage")
			TelemetryService.instance.captureException(apiError)
			throw handleProviderError(error, this.providerName)
		} finally {
			cleanupTimeoutAbort()
		}

		if (lastUsage) {
			yield { type: "usage", ...mistralUsage(lastUsage) }
		}
	}

	private convertToolChoiceForMistral(
		toolChoice: OpenAI.Chat.ChatCompletionCreateParams["tool_choice"],
	): MistralToolChoice | undefined {
		if (!toolChoice) {
			// Default to "any" to require tool use (existing contract)
			return "any"
		}
		if (typeof toolChoice === "string") {
			switch (toolChoice) {
				case "none":
					return undefined
				case "auto":
					return "auto"
				case "required":
					return "any"
				default:
					return "auto"
			}
		}
		if (typeof toolChoice === "object" && "function" in toolChoice) {
			return {
				type: "function",
				function: { name: toolChoice.function.name },
			}
		}
		return "auto"
	}

	/**
	 * Convert OpenAI tool definitions to Mistral format.
	 * Mistral uses the same format as OpenAI for function tools.
	 */
	private convertToolsForMistral(tools: OpenAI.Chat.ChatCompletionTool[]): MistralTool[] {
		return tools
			.filter((tool) => tool.type === "function")
			.map((tool) => ({
				type: "function" as const,
				function: {
					name: tool.function.name,
					description: tool.function.description,
					// Mistral SDK requires parameters to be defined, use empty object as fallback
					parameters: (tool.function.parameters as Record<string, unknown>) || {},
				},
			}))
	}

	/** The profile's model, sampling and reasoning settings, the same for the streaming and the one-shot request. */
	private requestSettings() {
		const { id, maxTokens, temperature, reasoningEffort } = this.getModel()
		// reasoningEffort is set only for models that list effort levels; undefined is not sent.
		return { model: id, maxTokens, temperature, reasoningEffort }
	}

	override getModel() {
		const { id, info } = resolveCatalogModel(this.options.apiModelId, providerModelDefinitions.mistral)
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: MISTRAL_DEFAULT_TEMPERATURE,
		})
		return { id, info, ...params }
	}

	async completePrompt(prompt: string): Promise<string> {
		return (await this.completePromptWithUsage(prompt)).text
	}

	async completePromptWithUsage(
		prompt: string,
		options?: { signal?: AbortSignal; reasoning?: "default" | "low" },
	): Promise<CompletionResult> {
		const settings = this.requestSettings()
		const { model } = settings
		let timedOut = false
		let timer: ReturnType<typeof setTimeout> | undefined
		let cleanupTimeoutAbort: (() => void) | undefined

		try {
			const request = {
				...settings,
				messages: [{ role: "user" as const, content: prompt }],
			}
			let response
			if (options?.signal) {
				const handle = createRequestAbortController(options.signal)
				cleanupTimeoutAbort = handle.cleanup
				timer = setTimeout(() => {
					timedOut = true
					handle.controller.abort(
						new DOMException(`Mistral request timed out after ${this.timeoutMs}ms`, "TimeoutError"),
					)
				}, this.timeoutMs)
				response = await this.client.chat.complete(request, {
					fetchOptions: { signal: handle.controller.signal },
				})
			} else {
				response = await this.client.chat.complete(request)
			}

			// SDK 2.x types the choice's message as optional.
			const content = response.choices?.[0]?.message?.content
			const usage = response.usage ? mistralUsage(response.usage) : undefined

			if (Array.isArray(content)) {
				// Only return text content, filter out thinking content for non-streaming
				const text = (content as ContentChunkWithThinking[])
					.filter((c) => c.type === "text" && c.text)
					.map((c) => c.text || "")
					.join("")
				return { text, usage }
			}

			return { text: content || "", usage }
		} catch (error) {
			const effectiveError = timedOut
				? Object.assign(new Error(`Mistral request timed out after ${this.timeoutMs}ms`), {
						name: "TimeoutError",
					})
				: error
			const errorMessage = effectiveError instanceof Error ? effectiveError.message : String(effectiveError)
			const apiError = new ApiProviderError(errorMessage, this.providerName, model, "completePrompt")
			TelemetryService.instance.captureException(apiError)
			throw handleProviderError(effectiveError, this.providerName)
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer)
			}
			cleanupTimeoutAbort?.()
		}
	}
}
