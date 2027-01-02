import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import { type ModelInfo, type UnknownModelPolicy, resolveCatalogModel } from "@tumble-code/types"

import { type ApiHandlerOptions, getModelMaxOutputTokens } from "@tumble-code/core/browser"
import { ApiStream, ApiStreamUsageChunk } from "../transform/stream"
import { convertToOpenAiMessages } from "../transform/openai-format"
import { streamChatCompletion } from "../transform/chat-completions-stream"

import type { CompletionResult, SingleCompletionHandler, ApiHandlerCreateMessageMetadata } from "../index"
import { DEFAULT_HEADERS } from "./constants"
import { BaseProvider } from "./base-provider"
import { handleProviderError } from "./utils/error-handler"
import { createRequestAbortController } from "./utils/request-abort"
import { openAiCompletionUsage, openAiUsageChunk } from "./utils/completion-usage"
import { wireCaptureFetch } from "./utils/wire-capture"

/** Binary reasoning switch some OpenAI-compatible APIs (e.g. Z.ai) accept next to the standard params. */
type ThinkingParam = { thinking?: { type: "enabled" } }

/**
 * Provider-specific fields of a streamed request (reasoning switches and the like), sent next
 * to the standard Chat Completions params.
 */
type ExtraStreamParams = Record<string, unknown>

type BaseOpenAiCompatibleProviderOptions<ModelName extends string> = ApiHandlerOptions & {
	providerName: string
	baseURL: string
	defaultProviderModelId: ModelName
	providerModels: Record<ModelName, ModelInfo>
	/** What `getModel` does with an id missing from `providerModels`; keeps the id unless set. */
	unknownModelPolicy?: UnknownModelPolicy
	defaultTemperature?: number
}

export abstract class BaseOpenAiCompatibleProvider<ModelName extends string>
	extends BaseProvider
	implements SingleCompletionHandler
{
	protected readonly providerName: string
	protected readonly baseURL: string
	protected readonly defaultTemperature: number
	protected readonly defaultProviderModelId: ModelName
	protected readonly providerModels: Record<ModelName, ModelInfo>
	protected readonly unknownModelPolicy: UnknownModelPolicy

	protected readonly options: ApiHandlerOptions

	protected client: OpenAI | null = null
	private readonly activeControllers = new Set<AbortController>()

	constructor({
		providerName,
		baseURL,
		defaultProviderModelId,
		providerModels,
		unknownModelPolicy,
		defaultTemperature,
		...options
	}: BaseOpenAiCompatibleProviderOptions<ModelName>) {
		super()

		this.providerName = providerName
		this.baseURL = baseURL
		this.defaultProviderModelId = defaultProviderModelId
		this.providerModels = providerModels
		this.unknownModelPolicy = unknownModelPolicy ?? "keep-id"
		this.defaultTemperature = defaultTemperature ?? 0

		this.options = options

		if (!this.options.apiKey) {
			throw new Error("API key is required")
		}

		this.client = new OpenAI({
			baseURL,
			apiKey: this.options.apiKey || "not-provided",
			defaultHeaders: DEFAULT_HEADERS,
			timeout: this.timeoutMs,
			fetch: wireCaptureFetch,
		})
	}

	/**
	 * Gets the client, recreating it if it was previously destroyed.
	 */
	protected getClient(): OpenAI {
		if (!this.client) {
			this.client = new OpenAI({
				baseURL: this.baseURL,
				apiKey: this.options.apiKey || "not-provided",
				defaultHeaders: DEFAULT_HEADERS,
				timeout: this.timeoutMs,
				fetch: wireCaptureFetch,
			})
		}
		return this.client
	}

	/**
	 * Whether a streamed request carries `parallel_tool_calls`. Off for APIs whose request
	 * schema does not have the field.
	 */
	protected readonly sendsParallelToolCalls: boolean = true

	/**
	 * Whether inline `<think>` tags are parsed into reasoning chunks. DeepSeek sends its
	 * reasoning exclusively in `reasoning_content` and leaves literal `<think>` text alone.
	 */
	protected readonly parseThinkTags: boolean = true

	/** The conversation in Chat Completions form, system prompt first. */
	protected convertMessages(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
	): OpenAI.Chat.ChatCompletionMessageParam[] {
		return [{ role: "system", content: systemPrompt }, ...convertToOpenAiMessages(messages)]
	}

	/** The output limit and `temperature` of a streamed request. */
	protected getSamplingParams(): { max_tokens?: number; max_completion_tokens?: number; temperature?: number } {
		const { id: model, info } = this.getModel()

		return {
			// Centralized cap: clamp to 20% of the context window (unless provider-specific exceptions apply)
			max_tokens:
				getModelMaxOutputTokens({
					modelId: model,
					model: info,
					settings: this.options,
					format: "openai",
				}) ?? undefined,
			...(info.supportsTemperature === false
				? {}
				: { temperature: this.options.modelTemperature ?? info.defaultTemperature ?? this.defaultTemperature }),
		}
	}

	/** Provider-specific fields of a request, streamed or one-shot; the default is the binary reasoning switch. */
	protected getExtraStreamParams(): ExtraStreamParams {
		return this.binaryThinkingParam()
	}

	/** `thinking: { type: "enabled" }` when reasoning is on and the model has the binary switch. */
	private binaryThinkingParam(): ThinkingParam {
		return this.options.enableReasoningEffort && this.getModel().info.supportsReasoningBinary
			? { thinking: { type: "enabled" } }
			: {}
	}

	protected async createStream(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): Promise<{
		stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
		controller: AbortController
		cleanup: () => void
	}> {
		const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
			model: this.getModel().id,
			...this.getSamplingParams(),
			messages: this.convertMessages(systemPrompt, messages),
			stream: true,
			// Without this the API sends no final usage chunk (and no cache figures).
			stream_options: { include_usage: true },
			tools: this.convertToolsForOpenAI(metadata?.tools, this.options),
			tool_choice: metadata?.tool_choice,
			...(this.sendsParallelToolCalls && { parallel_tool_calls: metadata?.parallelToolCalls ?? true }),
			...this.getExtraStreamParams(),
		}

		// A fresh controller for this request: the task's signal (the Stop button) or
		// cancelRequest() aborts it, and createMessage removes it once the stream ends.
		const { controller, cleanup } = createRequestAbortController(metadata?.signal)
		this.activeControllers.add(controller)

		try {
			const stream = await this.getClient().chat.completions.create(params, { signal: controller.signal })
			return { stream, controller, cleanup }
		} catch (error) {
			this.activeControllers.delete(controller)
			cleanup()
			throw handleProviderError(error, this.providerName)
		}
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const { stream, controller, cleanup } = await this.createStream(systemPrompt, messages, metadata)

		try {
			yield* streamChatCompletion(stream, {
				thinkTags: this.parseThinkTags,
				mapUsage: (usage) => this.processUsageMetrics(usage, this.getModel().info),
			})
		} catch (error) {
			throw handleProviderError(error, this.providerName)
		} finally {
			this.activeControllers.delete(controller)
			cleanup()
		}
	}

	protected processUsageMetrics(usage: any, modelInfo?: any): ApiStreamUsageChunk {
		return openAiUsageChunk(usage ?? {}, { modelInfo })
	}

	async completePrompt(prompt: string): Promise<string> {
		return (await this.completePromptWithUsage(prompt)).text
	}

	async completePromptWithUsage(
		prompt: string,
		options?: { signal?: AbortSignal; reasoning?: "default" | "low" },
	): Promise<CompletionResult> {
		const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
			model: this.getModel().id,
			messages: [{ role: "user", content: prompt }],
			...this.getExtraStreamParams(),
		}

		const response = await this.sendCompletion(params, options?.signal)

		return {
			text: response.choices?.[0]?.message.content || "",
			usage: openAiCompletionUsage(response.usage),
		}
	}

	/**
	 * Sends a one-shot (non-streamed) request that cancelRequest() or `signal` can abort;
	 * errors are rethrown through handleProviderError.
	 */
	protected async sendCompletion(
		params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		signal?: AbortSignal,
	): Promise<OpenAI.Chat.Completions.ChatCompletion> {
		const { controller, cleanup } = createRequestAbortController(signal)
		this.activeControllers.add(controller)
		try {
			return await this.getClient().chat.completions.create(params, { signal: controller.signal })
		} catch (error) {
			throw handleProviderError(error, this.providerName)
		} finally {
			this.activeControllers.delete(controller)
			cleanup()
		}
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

	override getModel() {
		const { id, info } = resolveCatalogModel(this.options.apiModelId, {
			models: this.providerModels,
			defaultModelId: this.defaultProviderModelId,
			unknownModelPolicy: this.unknownModelPolicy,
		})

		return { id: id as ModelName, info }
	}
}
