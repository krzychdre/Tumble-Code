import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	type ModelInfo,
	openAiModelInfoSaneDefaults,
	LMSTUDIO_DEFAULT_TEMPERATURE,
	resolveExecutionPolicy,
} from "@tumble-code/types"

import { getModelMaxOutputTokens, type ApiHandlerOptions } from "@tumble-code/core/browser"

import { flattenMessagesForTokenCount } from "../../utils/flattenMessagesForTokenCount"
import { BlockTokenCountCache } from "../../utils/BlockTokenCountCache"

import { convertToOpenAiMessages } from "../transform/openai-format"
import { convertToR1Format } from "../transform/r1-format"
import { ApiStream } from "../transform/stream"
import { streamChatCompletion } from "../transform/chat-completions-stream"

import { BaseProvider } from "./base-provider"
import type { CompletionResult, SingleCompletionHandler, ApiHandlerCreateMessageMetadata } from "../index"
import { openAiCompletionUsage, openAiUsageChunk } from "./utils/completion-usage"
import { normalizeLmStudioBaseUrl } from "./fetchers/lmstudio"
import { getModelsFromCache } from "./fetchers/modelCache"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"
import { handleProviderError } from "./utils/error-handler"
import { createRequestAbortController } from "./utils/request-abort"
import { logger } from "../../utils/logging"
import { wireCaptureFetch } from "./utils/wire-capture"

/**
 * LM Studio reports most failures (model not loaded, context too small) only in its own
 * developer log, so every error shows this hint. The HTTP status still travels on the
 * error for the retry loop and the background-model fallback.
 */
const LM_STUDIO_ERROR_HINT =
	"Please check the LM Studio developer logs to debug what went wrong. You may need to load the model with a larger context length to work with Tumble Code's prompts."

export class LmStudioHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	private client: OpenAI | null = null
	private readonly activeControllers = new Set<AbortController>()
	private readonly providerName = "LM Studio"
	// Per-block counts of the last request's prompt, so the next request only
	// tokenizes the blocks it adds. Lives and dies with this handler.
	private readonly inputTokenCache = new BlockTokenCountCache()

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options
		this.client = this.createClient()
	}

	private createClient(): OpenAI {
		return new OpenAI({
			baseURL: `${normalizeLmStudioBaseUrl(this.options.lmStudioBaseUrl)}/v1`,
			// LM Studio uses "noop" as a placeholder API key.
			apiKey: "noop",
			timeout: this.timeoutMs,
			fetch: wireCaptureFetch,
		})
	}

	/**
	 * Gets the client, recreating it if it was previously destroyed.
	 */
	private getClient(): OpenAI {
		if (!this.client) {
			this.client = this.createClient()
		}
		return this.client
	}

	cancelRequest(destroyClient: boolean = false): void {
		const controllers = [...this.activeControllers]
		this.activeControllers.clear()
		for (const controller of controllers) {
			controller.abort()
		}

		if (destroyClient && this.client) {
			this.client = null
		}
	}

	private formatErrorWithHint(msg: string): string {
		return msg ? `${msg}\n\n${LM_STUDIO_ERROR_HINT}` : LM_STUDIO_ERROR_HINT
	}

	private convertMessages(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
	): OpenAI.Chat.ChatCompletionMessageParam[] {
		const systemMessage: OpenAI.Chat.ChatCompletionSystemMessageParam = { role: "system", content: systemPrompt }
		if (this.options.openAiPreserveReasoning) {
			return [
				systemMessage,
				...convertToR1Format(messages, {
					mergeToolResultText: true,
					reasoningFields: ["reasoning_content", "reasoning"],
				}),
			]
		}
		return [systemMessage, ...convertToOpenAiMessages(messages)]
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const { id: modelId, info: modelInfo } = this.getModel()
		const openAiMessages = this.convertMessages(systemPrompt, messages)
		const policy = resolveExecutionPolicy(this.options)

		let assistantText = ""
		let sawServerUsage = false

		try {
			const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming & { draft_model?: string } = {
				model: modelId,
				messages: openAiMessages,
				temperature: this.options.modelTemperature ?? LMSTUDIO_DEFAULT_TEMPERATURE,
				stream: true,
				stream_options: { include_usage: true },
				tools: this.convertToolsForOpenAI(metadata?.tools, this.options),
				tool_choice: metadata?.tool_choice,
				parallel_tool_calls: policy.parallelToolCalls ? (metadata?.parallelToolCalls ?? true) : false,
			}

			if (policy.enforceOutputTokenCap) {
				const maxTokens = getModelMaxOutputTokens({ modelId, model: modelInfo, settings: this.options })
				if (typeof maxTokens === "number" && maxTokens > 0) {
					params.max_completion_tokens = maxTokens
				}
			}

			if (this.options.lmStudioSpeculativeDecodingEnabled && this.options.lmStudioDraftModelId) {
				params.draft_model = this.options.lmStudioDraftModelId
			}

			const { controller, cleanup } = createRequestAbortController(metadata?.signal)
			this.activeControllers.add(controller)
			let results
			try {
				results = await this.getClient().chat.completions.create(params, {
					signal: controller.signal,
				})
			} catch (error) {
				this.activeControllers.delete(controller)
				cleanup()
				throw error
			}

			try {
				// Local reasoning models write their thoughts inline in <think> tags, or,
				// with LM Studio's "separate reasoning_content" setting, in reasoning_content.
				yield* streamChatCompletion(results, {
					thinkTags: true,
					mapUsage: (usage) => {
						sawServerUsage = true
						return openAiUsageChunk(usage, { modelInfo })
					},
					// Output tokens are counted locally over raw content, reasoning, and tool calls
					// only if the server omits usage.
					onChunk: (chunk) => {
						const delta = chunk.choices?.[0]?.delta as
							| {
									content?: string | null
									reasoning_content?: unknown
									reasoning?: unknown
									tool_calls?: unknown
							  }
							| undefined
						if (!delta) {
							return
						}
						if (delta.content) {
							assistantText += delta.content
						}
						const reasoningText = extractReasoningFromDelta(delta)
						if (reasoningText) {
							assistantText += reasoningText
						}
						if (Array.isArray(delta.tool_calls)) {
							for (const tc of delta.tool_calls) {
								if (tc?.function?.name) {
									assistantText += tc.function.name
								}
								if (tc?.function?.arguments) {
									assistantText += tc.function.arguments
								}
							}
						}
					},
				})

				if (!sawServerUsage) {
					let inputTokens = 0
					try {
						inputTokens = await this.countInputTokens([
							{ type: "text", text: systemPrompt },
							...flattenMessagesForTokenCount(messages),
						])
					} catch (err) {
						logger.error("[LmStudio] Failed to count input tokens:", err)
						inputTokens = 0
					}

					let outputTokens = 0
					try {
						outputTokens = await this.countTokens([{ type: "text", text: assistantText }])
					} catch (err) {
						logger.error("[LmStudio] Failed to count output tokens:", err)
						outputTokens = 0
					}

					yield {
						type: "usage",
						inputTokens,
						outputTokens,
					} as const
				}
			} finally {
				this.activeControllers.delete(controller)
				cleanup()
			}
		} catch (error) {
			throw handleProviderError(error, this.providerName, {
				messageTransformer: (msg) => this.formatErrorWithHint(msg),
			})
		}
	}

	/**
	 * The prompt size estimate: the same number `countTokens` gives for these
	 * blocks, but blocks already counted for an earlier request are not
	 * tokenized again (the history only grows between requests).
	 */
	private countInputTokens(content: Anthropic.Messages.ContentBlockParam[]): Promise<number> {
		return this.inputTokenCache.count(content, `lmstudio:${this.getModel().id}`)
	}

	override getModel(): { id: string; info: ModelInfo } {
		return resolveLmStudioModel(this.options)
	}

	async completePrompt(prompt: string): Promise<string> {
		return (await this.completePromptWithUsage(prompt)).text
	}

	async completePromptWithUsage(
		prompt: string,
		options?: { signal?: AbortSignal; reasoning?: "default" | "low" },
	): Promise<CompletionResult> {
		try {
			// Create params object with optional draft model
			const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming & { draft_model?: string } = {
				model: this.getModel().id,
				messages: [{ role: "user", content: prompt }],
				temperature: this.options.modelTemperature ?? LMSTUDIO_DEFAULT_TEMPERATURE,
				stream: false,
			}

			// Add draft model if speculative decoding is enabled and a draft model is specified
			if (this.options.lmStudioSpeculativeDecodingEnabled && this.options.lmStudioDraftModelId) {
				params.draft_model = this.options.lmStudioDraftModelId
			}

			const { controller, cleanup } = createRequestAbortController(options?.signal)
			this.activeControllers.add(controller)
			let response
			try {
				response = await this.getClient().chat.completions.create(params, {
					signal: controller.signal,
				})
			} finally {
				this.activeControllers.delete(controller)
				cleanup()
			}
			return {
				text: response.choices?.[0]?.message?.content || "",
				usage: openAiCompletionUsage(response.usage),
			}
		} catch (error) {
			throw handleProviderError(error, this.providerName, {
				messageTransformer: (msg) => this.formatErrorWithHint(msg),
			})
		}
	}
}

/** The `{ id, info }` that `LmStudioHandler.getModel()` reports, without building a handler. */
export function resolveLmStudioModel(options: ApiHandlerOptions): { id: string; info: ModelInfo } {
	const models = getModelsFromCache("lmstudio", normalizeLmStudioBaseUrl(options.lmStudioBaseUrl))
	const info =
		models && options.lmStudioModelId && models[options.lmStudioModelId]
			? models[options.lmStudioModelId]
			: openAiModelInfoSaneDefaults

	return {
		id: options.lmStudioModelId || "",
		info: options.openAiPreserveReasoning ? { ...info, preserveReasoning: true } : info,
	}
}
