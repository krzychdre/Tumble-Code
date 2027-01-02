import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import { ApiProviderError, providerModelDefinitions, resolveCatalogModel } from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import type { ApiStream, ApiStreamThinkingBlockChunk } from "../transform/stream"
import { convertToResponsesApiInput } from "../transform/responses-api-input"
import { getModelParams } from "../transform/model-params"

import { DEFAULT_HEADERS } from "./constants"
import { BaseProvider } from "./base-provider"
import type { CompletionResult, SingleCompletionHandler, ApiHandlerCreateMessageMetadata } from "../index"
import { responsesApiCompletionUsage } from "./utils/completion-usage"
import { handleProviderError } from "./utils/error-handler"
import { isStrictTool } from "../transform/strict-json-schema"
import { ResponsesApiCore, type ResponsesApiErrorTexts } from "./responses-api/core"
import { wireCaptureFetch } from "./utils/wire-capture"

/**
 * xAI has no plain-fetch fallback, so only the texts of stream failures can be shown; they
 * are the same English texts OpenAI Native uses.
 */
const XAI_ERROR_TEXTS: ResponsesApiErrorTexts = {
	httpError: (status) => `Responses API error (${status})`,
	noResponseBody: "Responses API error: No response body",
	ownTextMarker: "Responses API",
	connectionFailed: (message) => `Failed to connect to Responses API: ${message}`,
	unexpectedConnectionError: "Unexpected error connecting to Responses API",
	streamErrorEvent: (message) => `Responses API error: ${message}`,
	responseFailed: (message) => `Response failed: ${message}`,
	streamProcessingError: (message) => `Error processing response stream: ${message}`,
	unexpectedStreamError: "Unexpected error processing response stream",
}

/**
 * The response's reasoning items, each with the function call that follows it in the output
 * (none: a message or nothing follows, so the item goes before the text). xAI wants every item
 * back unchanged and in its place, taken from the final event (troubleshooting-reasoning).
 */
function reasoningItemChunks(output: any[]): ApiStreamThinkingBlockChunk[] {
	return output.flatMap((item, index) => {
		if (item.type !== "reasoning") {
			return []
		}
		const next = output.slice(index + 1).find((later) => later.type !== "reasoning")
		return [
			{
				type: "thinking_block",
				block: { type: "reasoning_item", item },
				beforeToolUseId: next?.type === "function_call" ? next.call_id : undefined,
			},
		]
	})
}

export class XAIHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	private client: OpenAI
	private readonly providerName = "xAI"
	// Responses API event processing shared with OpenAI Native and Codex. No cost here: the
	// task prices xAI usage from the model info (long-context pricing included).
	private readonly core = new ResponsesApiCore({
		providerName: this.providerName,
		texts: XAI_ERROR_TEXTS,
		totalCost: () => undefined,
	})

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options

		// `||`, not `??`: openai 7 rejects an empty key before sending, openai 5 did not.
		const apiKey = this.options.xaiApiKey || "not-provided"

		this.client = new OpenAI({
			baseURL: "https://api.x.ai/v1",
			apiKey: apiKey,
			defaultHeaders: DEFAULT_HEADERS,
			timeout: this.timeoutMs,
			fetch: wireCaptureFetch,
		})
	}

	override getModel() {
		const { id, info } = resolveCatalogModel(this.options.apiModelId, providerModelDefinitions.xai)
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			// "Omitting a field uses the model's default for that field" (docs.x.ai best practices).
			defaultTemperature: undefined,
		})
		return { id, info, ...params }
	}

	// getModelParams returns the Chat Completions field; the Responses API takes reasoning.effort.
	private reasoningField({ reasoning }: ReturnType<XAIHandler["getModel"]>) {
		return reasoning ? { reasoning: { effort: reasoning.reasoning_effort } } : {}
	}

	/**
	 * Convert tools from OpenAI Chat Completions format to Responses API format.
	 * Chat Completions: { type: "function", function: { name, description, parameters } }
	 * Responses API: { type: "function", name, description, parameters }
	 *
	 * A tool for which `isStrictTool` holds (the profile's `strictTools` is on, not an
	 * MCP tool) gets the Chat Completions strict schema (convertToolSchemaForOpenAI:
	 * additionalProperties: false, every property required, `null` removed from union
	 * types) and `strict: true`; every other tool keeps its schema and is sent non-strict.
	 */
	private mapResponseTools(tools?: any[]): any[] | undefined {
		if (!tools?.length) {
			return undefined
		}
		return tools
			.filter((tool) => tool?.type === "function")
			.map((tool) => {
				const strict = isStrictTool(this.options, tool.function.name)
				return {
					type: "function",
					name: tool.function.name,
					description: tool.function.description,
					parameters: strict
						? this.convertToolSchemaForOpenAI(tool.function.parameters)
						: tool.function.parameters,
					strict,
				}
			})
	}

	cancelRequest(): void {
		this.core.cancel()
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const model = this.getModel()
		const state = this.core.createState()

		// Convert directly from Anthropic format to Responses API input format
		const input = convertToResponsesApiInput(messages)
		const responseTools = this.mapResponseTools(metadata?.tools)

		// Build request options
		const requestBody: Record<string, any> = {
			model: model.id,
			instructions: systemPrompt,
			input: input,
			stream: true,
			store: false, // Don't store responses server-side for privacy
			include: ["reasoning.encrypted_content"],
			// Routes the task's requests to one server, where its prefix is cached.
			prompt_cache_key: metadata?.taskId,
			...this.reasoningField(model),
		}

		if (model.maxTokens) {
			requestBody.max_output_tokens = model.maxTokens
		}

		if (model.temperature !== undefined) {
			requestBody.temperature = model.temperature
		}

		if (responseTools) {
			requestBody.tools = responseTools
			// Chat Completions' tool_choice shape, sent as is: requestBody is an untyped record.
			requestBody.tool_choice = metadata?.tool_choice ?? "auto"
			requestBody.parallel_tool_calls = metadata?.parallelToolCalls ?? true
		}

		const abortController = this.core.openRequest(metadata?.signal)

		try {
			const stream = (await this.client.responses.create(
				{
					...requestBody,
					stream: true,
				},
				// The task's signal: Stop closes the HTTP request.
				{ signal: abortController.signal },
			)) as unknown as AsyncIterable<any>

			for await (const event of stream) {
				yield* this.core.processEvent(event, model.info, state)
			}
			yield* reasoningItemChunks(state.lastResponseOutput ?? [])
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			const apiError = new ApiProviderError(errorMessage, this.providerName, model.id, "createMessage")
			TelemetryService.instance.captureException(apiError)
			// processEvent already formatted response.failed with the shared Responses API text.
			if (error instanceof Error && error.message.startsWith("Response failed:")) {
				throw error
			}
			throw handleProviderError(error, this.providerName)
		} finally {
			this.core.closeRequest(abortController)
		}
	}

	async completePrompt(prompt: string): Promise<string> {
		return (await this.completePromptWithUsage(prompt)).text
	}

	async completePromptWithUsage(
		prompt: string,
		options?: { signal?: AbortSignal; reasoning?: "default" | "low" },
	): Promise<CompletionResult> {
		const model = this.getModel()
		const abortController = this.core.openRequest(options?.signal)

		try {
			const response = await this.client.responses.create(
				{
					model: model.id,
					input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
					store: false,
					...this.reasoningField(model),
				},
				{ signal: abortController.signal },
			)

			// output_text is a convenience field on the Responses API response
			// The Responses API names its usage fields input_tokens/output_tokens.
			return {
				text: response.output_text || "",
				usage: responsesApiCompletionUsage(response.usage),
			}
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			const apiError = new ApiProviderError(errorMessage, this.providerName, model.id, "completePrompt")
			TelemetryService.instance.captureException(apiError)
			throw handleProviderError(error, this.providerName)
		} finally {
			this.core.closeRequest(abortController)
		}
	}
}
