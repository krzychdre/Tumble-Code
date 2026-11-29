import { Anthropic } from "@anthropic-ai/sdk"
import { Stream as AnthropicStream } from "@anthropic-ai/sdk/streaming"
import { CacheControlEphemeral } from "@anthropic-ai/sdk/resources"

import {
	type ModelInfo,
	ANTHROPIC_DEFAULT_MAX_TOKENS,
	ApiProviderError,
	selectAnthropicModel,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import { ApiStream } from "../transform/stream"
import { getModelParams } from "../transform/model-params"
import { filterNonAnthropicBlocks } from "../transform/anthropic-filter"
import { getAnthropicEffort, getAnthropicProviderReasoning } from "../transform/reasoning"
import { addAnthropicCacheControl, processAnthropicStream } from "../transform/anthropic-stream"

import { BaseProvider } from "./base-provider"
import type { CompletionResult, SingleCompletionHandler, ApiHandlerCreateMessageMetadata } from "../index"
import { anthropicCompletionUsage } from "./utils/completion-usage"
import {
	convertOpenAIToolsToAnthropic,
	convertOpenAIToolChoiceToAnthropic,
} from "../../core/prompts/tools/native-tools/converters"
import { wireCaptureFetch } from "./utils/wire-capture"
import { xApiKeyAuth } from "./utils/x-api-key-auth"

export class AnthropicHandler extends BaseProvider implements SingleCompletionHandler {
	private options: ApiHandlerOptions
	private client: Anthropic
	private readonly providerName = "Anthropic"

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options

		const useAuthToken = this.options.anthropicBaseUrl && this.options.anthropicUseAuthToken

		this.client = new Anthropic({
			baseURL: this.options.anthropicBaseUrl || undefined,
			...(useAuthToken ? { authToken: this.options.apiKey } : xApiKeyAuth(this.options.apiKey)),
			timeout: this.timeoutMs,
			fetch: wireCaptureFetch,
		})
	}

	async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		let stream: AnthropicStream<Anthropic.Messages.RawMessageStreamEvent>
		const cacheControl: CacheControlEphemeral = { type: "ephemeral" }
		const model = this.getModel()
		const { id: modelId, info } = model
		const betas = ["fine-grained-tool-streaming-2025-05-14"]
		const modelParams = this.modelParams(model)

		// Filter out non-Anthropic blocks (reasoning, thoughtSignature, etc.) before sending to the API
		const sanitizedMessages = filterNonAnthropicBlocks(messages)

		const nativeToolParams = {
			tools: convertOpenAIToolsToAnthropic(metadata?.tools ?? []),
			tool_choice: convertOpenAIToolChoiceToAnthropic(metadata?.tool_choice, metadata?.parallelToolCalls),
		}

		// Every Anthropic model we define supports prompt caching. Deriving the
		// branch from the model info (as the Vertex handler does) keeps newly
		// added models from silently falling into the uncached path.
		if (info.supportsPromptCache) {
			try {
				const requestParams = {
					...modelParams,
					// Setting cache breakpoint for system prompt so new tasks can reuse it.
					system: [{ text: systemPrompt, type: "text", cache_control: cacheControl }],
					// Cache breakpoints on the last two user messages: the latest
					// one is cached for the next request, the one before tells the
					// server where this request's cached prefix ends.
					messages: addAnthropicCacheControl(sanitizedMessages, cacheControl),
					stream: true,
					...nativeToolParams,
				}
				stream = await this.client.messages.create(
					requestParams as Anthropic.Messages.MessageCreateParamsStreaming,
					{
						headers: { "anthropic-beta": betas.join(",") },
						// The task's signal: Stop closes the HTTP request.
						signal: metadata?.signal,
					},
				)
			} catch (error) {
				TelemetryService.instance.captureException(
					new ApiProviderError(
						error instanceof Error ? error.message : String(error),
						this.providerName,
						modelId,
						"createMessage",
					),
				)
				throw error
			}
		} else {
			try {
				const requestParams = {
					...modelParams,
					system: [{ text: systemPrompt, type: "text" }],
					messages: sanitizedMessages,
					stream: true,
					...nativeToolParams,
				}
				stream = await this.client.messages.create(
					requestParams as Anthropic.Messages.MessageCreateParamsStreaming,
					{ signal: metadata?.signal },
				)
			} catch (error) {
				TelemetryService.instance.captureException(
					new ApiProviderError(
						error instanceof Error ? error.message : String(error),
						this.providerName,
						modelId,
						"createMessage",
					),
				)
				throw error
			}
		}

		yield* processAnthropicStream(stream, info)
	}

	getModel() {
		const { id, info } = selectAnthropicModel(this.options)

		const params = getModelParams({
			format: "anthropic",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: 0,
		})

		return { id, info, ...params }
	}

	/** The model, output limit, thinking and effort from the profile, the same for both request paths. */
	private modelParams({ id, maxTokens, info, reasoningBudget }: ReturnType<AnthropicHandler["getModel"]>) {
		const thinking = getAnthropicProviderReasoning({
			model: info,
			reasoningBudget,
			reasoningEffort: undefined,
			settings: this.options,
		})
		// The chosen effort level, sent apart from the thinking toggle. Omitted when unset or not
		// offered by this model, so the API runs the model's default.
		const effort = getAnthropicEffort({ model: info, settings: this.options })
		return {
			model: id,
			max_tokens: maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
			thinking,
			...(effort ? { output_config: { effort } } : {}),
		}
	}

	async completePrompt(prompt: string): Promise<string> {
		return (await this.completePromptWithUsage(prompt)).text
	}

	async completePromptWithUsage(prompt: string): Promise<CompletionResult> {
		const modelParams = this.modelParams(this.getModel())

		let message
		try {
			message = await this.client.messages.create({
				...modelParams,
				messages: [{ role: "user", content: prompt }],
				stream: false,
			} as Anthropic.Messages.MessageCreateParamsNonStreaming)
		} catch (error) {
			TelemetryService.instance.captureException(
				new ApiProviderError(
					error instanceof Error ? error.message : String(error),
					this.providerName,
					modelParams.model,
					"completePrompt",
				),
			)
			throw error
		}

		const content = message.content.find(({ type }) => type === "text")
		return {
			text: content?.type === "text" ? content.text : "",
			usage: anthropicCompletionUsage(message.usage),
		}
	}
}

/** The `{ id, info }` that `AnthropicHandler.getModel()` reports, without building a handler. */
export function resolveAnthropicModel(options: ApiHandlerOptions): { id: string; info: ModelInfo } {
	return selectAnthropicModel(options)
}
