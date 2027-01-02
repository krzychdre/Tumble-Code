import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"
import axios from "axios"

import {
	type ModelInfo,
	openAiModelInfoSaneDefaults,
	DEEP_SEEK_DEFAULT_TEMPERATURE,
	resolveExecutionPolicy,
} from "@tumble-code/types"

import { type ApiHandlerOptions } from "@tumble-code/core/browser"

import { convertToOpenAiMessages } from "../transform/openai-format"
import { convertToR1Format } from "../transform/r1-format"
import { ApiStream, ApiStreamChunk, ApiStreamUsageChunk } from "../transform/stream"
import { type ChatCompletionStreamOptions, streamChatCompletion } from "../transform/chat-completions-stream"
import { getModelParams } from "../transform/model-params"
import { TagMatcher } from "../../utils/tag-matcher"
import { logger } from "../../utils/logging"

import { DEFAULT_HEADERS } from "./constants"
import { BaseProvider } from "./base-provider"
import type { CompletionResult, SingleCompletionHandler, ApiHandlerCreateMessageMetadata } from "../index"
import { handleProviderError } from "./utils/error-handler"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"
import { createRequestAbortController } from "./utils/request-abort"
import { openAiCompletionUsage, openAiUsageChunk } from "./utils/completion-usage"
import { wireCaptureFetch } from "./utils/wire-capture"
import { buildOpenAiCompatModelsUrl, buildOpenAiCompatRequestConfig } from "./openai-compat/httpConfig"
import {
	type GLMChatCompletionParams,
	addAnthropicCacheControl,
	applyGLMThinkingParams,
	getUrlHost,
	isGrokXAI,
} from "./openai-compat/vendorQuirks"
import {
	buildO3NonStreamingRequestParams,
	buildO3StreamingRequestParams,
	isO3FamilyModel,
} from "./openai-compat/o3Family"

export class OpenAiHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	protected client: OpenAI | null = null
	private readonly activeControllers = new Set<AbortController>()
	private readonly providerName = "OpenAI"

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options
		// Client is created lazily on first use via getClient()
	}

	/**
	 * Creates or recreates the OpenAI SDK client.
	 * Called lazily on first request or after client destruction.
	 */
	private createClient(): OpenAI {
		const baseURL = this.options.openAiBaseUrl || "https://api.openai.com/v1"
		// `||`, not `??`: openai 7 rejects an empty key before sending, openai 5 did not.
		const apiKey = this.options.openAiApiKey || "not-provided"

		const headers = {
			...DEFAULT_HEADERS,
			...(this.options.openAiHeaders || {}),
		}

		return new OpenAI({
			baseURL,
			apiKey,
			defaultHeaders: headers,
			timeout: this.timeoutMs,
			fetch: wireCaptureFetch,
		})
	}

	/**
	 * Gets the client, creating it if necessary (lazy initialization).
	 */
	protected getClient(): OpenAI {
		if (!this.client) {
			this.client = this.createClient()
		}
		return this.client
	}

	/**
	 * Cancels the current in-flight request and optionally destroys the client.
	 *
	 * @param destroyClient - If true, nullify the client to force connection termination.
	 *                        The client will be lazily recreated on the next request.
	 */
	cancelRequest(destroyClient: boolean = false): void {
		// Abort all in-flight requests
		const controllers = [...this.activeControllers]
		this.activeControllers.clear()
		for (const controller of controllers) {
			controller.abort()
		}

		// Optionally destroy the client to sever HTTP connections
		if (destroyClient && this.client) {
			this.client = null
		}
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const { info: modelInfo, reasoning } = this.getModel()
		const modelId = this.options.openAiModelId ?? ""
		const deepseekReasoner = modelId.includes("deepseek-reasoner")

		if (isO3FamilyModel(modelId)) {
			yield* this.handleO3FamilyMessage(modelId, systemPrompt, messages, metadata)
			return
		}

		const convertedMessages = this.convertMessages(systemPrompt, messages, deepseekReasoner)

		if (!deepseekReasoner && modelInfo.supportsPromptCache) {
			this.addCacheControl(convertedMessages)
		}

		if (this.options.openAiStreamingEnabled ?? true) {
			const isGrokXAI = this._isGrokXAI(this.options.openAiBaseUrl)

			const requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
				model: modelId,
				...this.temperatureParam(modelInfo, deepseekReasoner),
				messages: convertedMessages,
				stream: true as const,
				...(isGrokXAI ? {} : { stream_options: { include_usage: true } }),
				...(reasoning && reasoning),
				tools: this.convertToolsForOpenAI(metadata?.tools, this.options),
				tool_choice: metadata?.tool_choice,
				parallel_tool_calls: this.resolveParallelToolCalls(metadata),
			}

			// Add max_tokens if needed
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)

			// Add GLM thinking parameter for GLM models (GLM-4.5, GLM-4.6, GLM-4.7, GLM-5)
			// when reasoning is enabled via settings
			this.addGLMThinkingIfNeeded(requestOptions as GLMChatCompletionParams, modelId, modelInfo)

			const handle = await this.openChatStream(requestOptions, metadata?.signal)

			yield* this.streamUntilDone(handle, {
				thinkTags: true,
				mapUsage: (usage) => this.processUsageMetrics(usage, modelInfo),
			})
		} else {
			const requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
				model: modelId,
				...this.temperatureParam(modelInfo, deepseekReasoner),
				messages: convertedMessages,
				...(reasoning && reasoning),
				// Tools are always present (minimum ALWAYS_AVAILABLE_TOOLS)
				tools: this.convertToolsForOpenAI(metadata?.tools, this.options),
				tool_choice: metadata?.tool_choice,
				parallel_tool_calls: this.resolveParallelToolCalls(metadata),
			}

			// Add max_tokens if needed
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)

			// Add GLM thinking parameter for GLM models (GLM-4.5, GLM-4.6, GLM-4.7, GLM-5)
			// when reasoning is enabled via settings
			this.addGLMThinkingIfNeeded(requestOptions as unknown as GLMChatCompletionParams, modelId, modelInfo)

			const response = await this.sendChatCompletion(requestOptions, metadata?.signal)
			yield* this.yieldNonStreamingResponse(response, modelInfo)
		}
	}

	/**
	 * Some OpenAI-Compatible models (e.g. claude-opus-4-7, claude-opus-4-8) reject `temperature`,
	 * so none is sent when the model info has `supportsTemperature: false`. Otherwise it is sent
	 * only when the user set one or the model needs its own default (deepseek-reasoner), so the
	 * server's default applies instead of a forced 0.
	 */
	private temperatureParam(modelInfo: ModelInfo, deepseekReasoner: boolean): { temperature?: number } {
		return modelInfo.supportsTemperature !== false && (this.options.modelTemperature != null || deepseekReasoner)
			? { temperature: this.options.modelTemperature ?? DEEP_SEEK_DEFAULT_TEMPERATURE }
			: {}
	}

	/**
	 * The request messages, system prompt first. deepseek-reasoner takes no system message, so
	 * its prompt goes first as a user message. With "Return reasoning to the model" on, each
	 * assistant message carries its reasoning under both names: DeepSeek, Z.ai and SGLang read
	 * `reasoning_content`, vLLM (0.10 and later) reads only `reasoning`. Text after tool results
	 * is merged into the last tool message, because a user message there makes these servers
	 * drop the reasoning of the turn.
	 */
	private convertMessages(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		deepseekReasoner: boolean,
	): OpenAI.Chat.ChatCompletionMessageParam[] {
		if (deepseekReasoner) {
			return convertToR1Format([{ role: "user", content: systemPrompt }, ...messages])
		}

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

	/** Marks the system prompt and the last two user messages as prompt-cache breakpoints. */
	private addCacheControl(messages: OpenAI.Chat.ChatCompletionMessageParam[]): void {
		addAnthropicCacheControl(messages)
	}

	protected processUsageMetrics(usage: any, modelInfo?: ModelInfo): ApiStreamUsageChunk {
		// Servers name the cache figures differently (nested under
		// `prompt_tokens_details` or Anthropic-style at the top level); the shared
		// reader knows every documented name, so this path and one-shot
		// completions report the same figures.
		return openAiUsageChunk(usage ?? {}, { modelInfo })
	}

	override getModel() {
		const { id, info } = resolveOpenAiModel(this.options)
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: 0,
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
		try {
			const model = this.getModel()
			const modelInfo = model.info

			const requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
				model: model.id,
				messages: [{ role: "user", content: prompt }],
			}

			// Add max_tokens if needed
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)
			this.addOneShotReasoning(requestOptions)

			const { controller, cleanup } = createRequestAbortController(options?.signal)
			this.activeControllers.add(controller)
			let response
			try {
				response = await this.getClient().chat.completions.create(
					requestOptions,
					this.chatRequestOptions(controller),
				)
			} finally {
				this.activeControllers.delete(controller)
				cleanup()
			}

			return {
				text: response.choices?.[0]?.message.content || "",
				usage: openAiCompletionUsage(response.usage),
			}
		} catch (error) {
			// One wrap for the whole method: the request error used to be wrapped here
			// and again by an inner catch ("OpenAI completion error: OpenAI completion
			// error: ..."), and the outer wrap dropped the HTTP status.
			throw handleProviderError(error, this.providerName)
		}
	}

	/** The reasoning fields createMessage sends, for a one-shot completion. */
	protected addOneShotReasoning(
		requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
	): void {
		const { id, info, reasoning } = this.getModel()
		Object.assign(requestOptions, reasoning)
		this.addGLMThinkingIfNeeded(requestOptions as unknown as GLMChatCompletionParams, id, info)
	}

	private async *handleO3FamilyMessage(
		modelId: string,
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const modelInfo = this.getModel().info
		const input = {
			modelId,
			systemPrompt,
			messages,
			modelInfo,
			options: this.options,
			tools: this.convertToolsForOpenAI(metadata?.tools, this.options),
			metadata,
			parallelToolCalls: this.resolveParallelToolCalls(metadata),
		}

		if (this.options.openAiStreamingEnabled ?? true) {
			const requestOptions = buildO3StreamingRequestParams({
				...input,
				isGrokXAI: this._isGrokXAI(this.options.openAiBaseUrl),
			})
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)
			const handle = await this.openChatStream(requestOptions, metadata?.signal)
			yield* this.streamUntilDone(handle, {
				mapUsage: (usage) => this.processUsageMetrics(usage, modelInfo),
			})
		} else {
			const requestOptions = buildO3NonStreamingRequestParams(input)
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)
			const response = await this.sendChatCompletion(requestOptions, metadata?.signal)
			yield* this.yieldNonStreamingResponse(response, modelInfo)
		}
	}

	/**
	 * Opens a streamed Chat Completions request that the task's signal (the Stop button) or
	 * cancelRequest() aborts. A request that fails to start is rethrown through
	 * handleProviderError; streamUntilDone clears the controller once the stream ends.
	 */
	protected async openChatStream(
		params: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
		taskSignal: AbortSignal | undefined,
		providerName: string = this.providerName,
	): Promise<{
		stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
		controller: AbortController
		cleanup: () => void
	}> {
		const { controller, cleanup } = createRequestAbortController(taskSignal)
		this.activeControllers.add(controller)
		try {
			const stream = await this.getClient().chat.completions.create(params, this.chatRequestOptions(controller))
			return { stream, controller, cleanup }
		} catch (error) {
			this.activeControllers.delete(controller)
			cleanup()
			throw handleProviderError(error, providerName)
		}
	}

	/** Streams a response opened by openChatStream and releases its abort controller at the end. */
	protected async *streamUntilDone(
		handle: {
			stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
			controller: AbortController
			cleanup: () => void
		},
		options: ChatCompletionStreamOptions,
	): ApiStream {
		try {
			yield* streamChatCompletion(handle.stream, options)
		} finally {
			this.activeControllers.delete(handle.controller)
			handle.cleanup()
		}
	}

	/** The chunks of a non-streamed response: its reasoning, tool calls, text (empty when none), and usage. */
	private *yieldNonStreamingResponse(
		response: OpenAI.Chat.Completions.ChatCompletion,
		modelInfo: ModelInfo,
	): Generator<ApiStreamChunk> {
		const message = response.choices?.[0]?.message
		const reasoningText = extractReasoningFromDelta(message)
		if (reasoningText) {
			yield { type: "reasoning", text: reasoningText }
		}
		if (message?.tool_calls) {
			for (const toolCall of message.tool_calls) {
				if (toolCall.type === "function") {
					yield {
						type: "tool_call",
						id: toolCall.id,
						name: toolCall.function.name,
						arguments: toolCall.function.arguments,
					}
				}
			}
		}
		if (message?.content) {
			const matcher = new TagMatcher(
				["think", "thought"],
				(chunk) => ({ type: chunk.matched ? "reasoning" : "text", text: chunk.data }) as const,
			)
			yield* matcher.update(message.content)
			yield* matcher.final()
		} else {
			yield { type: "text", text: "" }
		}
		const finishReason = response.choices?.[0]?.finish_reason
		if (finishReason) {
			yield { type: "finish_reason", finishReason }
		}
		yield this.processUsageMetrics(response.usage, modelInfo)
	}

	/** Same as openChatStream for a non-streamed request; the controller is released on return. */
	private async sendChatCompletion(
		params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		taskSignal: AbortSignal | undefined,
	) {
		const { controller, cleanup } = createRequestAbortController(taskSignal)
		this.activeControllers.add(controller)
		try {
			return await this.getClient().chat.completions.create(params, this.chatRequestOptions(controller))
		} catch (error) {
			throw handleProviderError(error, this.providerName)
		} finally {
			this.activeControllers.delete(controller)
			cleanup()
		}
	}

	private chatRequestOptions(controller: AbortController): OpenAI.RequestOptions {
		return { signal: controller.signal }
	}

	// The hostname, without the port, so a base URL with an explicit port
	// still matches the x.ai check below.
	protected _getUrlHost(baseUrl?: string): string {
		return getUrlHost(baseUrl)
	}

	private _isGrokXAI(baseUrl?: string): boolean {
		return isGrokXAI(this._getUrlHost(baseUrl))
	}

	/**
	 * Adds max_completion_tokens to the request body if needed based on provider configuration
	 * Note: max_tokens is deprecated in favor of max_completion_tokens as per OpenAI documentation
	 * O3 family models handle max_tokens separately in handleO3FamilyMessage
	 */
	protected addMaxTokensIfNeeded(
		requestOptions:
			| OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming
			| OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		modelInfo: ModelInfo,
	): void {
		if (resolveExecutionPolicy(this.options).enforceOutputTokenCap) {
			const reserved = this.getModel().maxTokens
			const requested =
				this.options.includeMaxTokens === true ? this.options.modelMaxTokens || modelInfo.maxTokens : undefined
			const limits = [reserved, requested].filter((n): n is number => typeof n === "number" && n > 0)
			if (limits.length > 0) {
				requestOptions.max_completion_tokens = Math.min(...limits)
			}
			return
		}

		// Only add max_completion_tokens if includeMaxTokens is true
		if (this.options.includeMaxTokens === true) {
			// Use user-configured modelMaxTokens if available, otherwise fall back to model's default maxTokens
			// Using max_completion_tokens as max_tokens is deprecated
			const limit = this.options.modelMaxTokens || modelInfo.maxTokens
			if (typeof limit === "number" && limit > 0) {
				requestOptions.max_completion_tokens = limit
			}
		}
	}

	/**
	 * `parallel_tool_calls` for a request. Driven by `ExecutionPolicy.parallelToolCalls`.
	 */
	private resolveParallelToolCalls(metadata?: ApiHandlerCreateMessageMetadata): boolean {
		return resolveExecutionPolicy(this.options).parallelToolCalls ? (metadata?.parallelToolCalls ?? true) : false
	}

	/**
	 * Adds GLM thinking parameter for GLM models (GLM-4.5, GLM-4.6, GLM-4.7, GLM-5)
	 * when used through custom OpenAI-compatible providers.
	 */
	protected addGLMThinkingIfNeeded(
		requestOptions: GLMChatCompletionParams,
		modelId: string,
		modelInfo: ModelInfo,
	): void {
		applyGLMThinkingParams(requestOptions, modelId, modelInfo, this.options)
	}
}

export async function getOpenAiModels(baseUrl?: string, apiKey?: string, openAiHeaders?: Record<string, string>) {
	try {
		if (!baseUrl) {
			return []
		}

		// Trim whitespace from baseUrl to handle cases where users accidentally include spaces
		const trimmedBaseUrl = baseUrl.trim()

		if (!URL.canParse(trimmedBaseUrl)) {
			return []
		}

		const config = buildOpenAiCompatRequestConfig(apiKey, openAiHeaders)
		const response = await axios.get(buildOpenAiCompatModelsUrl(trimmedBaseUrl), config)
		const modelsArray = response.data?.data?.map((model: any) => model.id) || []
		return [...new Set<string>(modelsArray)]
	} catch (error) {
		logger.error("[getOpenAiModels] Failed to fetch OpenAI models:", error)
		return []
	}
}

/**
 * The `{ id, info }` that `OpenAiHandler.getModel()` reports, without building a handler.
 * "Return reasoning to the model" sets `preserveReasoning`, so the task keeps the stored
 * reasoning blocks in the history it sends to this handler.
 */
export function resolveOpenAiModel(options: ApiHandlerOptions): { id: string; info: ModelInfo } {
	const info = options.openAiCustomModelInfo ?? openAiModelInfoSaneDefaults
	return {
		id: options.openAiModelId ?? "",
		info: options.openAiPreserveReasoning ? { ...info, preserveReasoning: true } : info,
	}
}
