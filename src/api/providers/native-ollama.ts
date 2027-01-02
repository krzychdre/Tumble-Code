import { AsyncLocalStorage } from "node:async_hooks"
import * as crypto from "node:crypto"
import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { Message, Ollama, Tool as OllamaTool, type ChatRequest, type Config as OllamaOptions } from "ollama"
import {
	ModelInfo,
	openAiModelInfoSaneDefaults,
	DEEP_SEEK_DEFAULT_TEMPERATURE,
	resolveExecutionPolicy,
} from "@tumble-code/types"
import { ApiStream } from "../transform/stream"
import { BaseProvider } from "./base-provider"
import { getModelMaxOutputTokens, shouldUseReasoningEffort, type ApiHandlerOptions } from "@tumble-code/core/browser"
import { getErrorCode, getOllamaModelInfo, getOllamaModels, normalizeOllamaBaseUrl } from "./fetchers/ollama"
import { getModelsFromCache } from "./fetchers/modelCache"
import { handleProviderError } from "./utils/error-handler"
import { createRequestAbortController } from "./utils/request-abort"
import { getApiErrorStatus } from "../apiErrors"
import { TagMatcher } from "../../utils/tag-matcher"
import type { CompletionResult, SingleCompletionHandler, ApiHandlerCreateMessageMetadata } from "../index"
import { ollamaCompletionUsage } from "./utils/completion-usage"
import { wireCaptureFetch } from "./utils/wire-capture"
import { logger } from "../../utils/logging"
import { splitAssistantContent, splitUserContent } from "../transform/split-content"

interface OllamaChatOptions {
	temperature?: number
	num_ctx?: number
	num_predict?: number
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function extractReasoningText(content: Anthropic.Messages.ContentBlockParam[]): string {
	const parts: string[] = []
	for (const part of content) {
		const block = part as { type: string; text?: unknown; thinking?: unknown }
		if (block.type === "reasoning" && typeof block.text === "string" && block.text.length > 0) {
			parts.push(block.text)
		} else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
			parts.push(block.thinking)
		}
	}
	return parts.join("\n")
}

function convertToOllamaMessages(
	anthropicMessages: Anthropic.Messages.MessageParam[],
	options?: { preserveReasoning?: boolean },
): Message[] {
	const ollamaMessages: Message[] = []
	const toolNamesById = new Map<string, string>()

	for (const anthropicMessage of anthropicMessages) {
		if (typeof anthropicMessage.content === "string") {
			ollamaMessages.push({
				role: anthropicMessage.role,
				content: anthropicMessage.content,
			})
		} else {
			if (anthropicMessage.role === "user") {
				const { nonToolMessages, toolMessages } = splitUserContent(anthropicMessage.content)
				const toolResultImages: string[] = []

				// Process tool result messages FIRST since they must follow the tool use messages
				toolMessages.forEach((toolMessage) => {
					// The Anthropic SDK allows tool results to be a string or an array of text and image blocks, enabling rich and structured content. In contrast, the Ollama SDK only supports tool results as a single string, so we map the Anthropic tool result parts into one concatenated string to maintain compatibility.
					let content: string

					if (typeof toolMessage.content === "string") {
						content = toolMessage.content
					} else {
						content =
							toolMessage.content
								?.map((part) => {
									if (part.type === "image") {
										// Handle base64 images only (Anthropic SDK uses base64)
										// Ollama expects raw base64 strings, not data URLs
										if ("source" in part && part.source.type === "base64") {
											toolResultImages.push(part.source.data)
										}
										return "(see following user message for image)"
									}
									return part.type === "text" ? part.text : ""
								})
								.join("\n") ?? ""
					}
					const toolName = toolNamesById.get(toolMessage.tool_use_id)
					ollamaMessages.push({
						role: "tool",
						...(toolName ? { tool_name: toolName } : {}),
						content,
					})
				})

				// Process non-tool messages (and preserve any images extracted from tool_result blocks,
				// since Ollama chat templates drop images attached to role: "tool" messages).
				if (nonToolMessages.length > 0) {
					// Separate text and images for Ollama
					const textContent = nonToolMessages
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n")

					const imageData: string[] = [...toolResultImages]
					nonToolMessages.forEach((part) => {
						if (part.type === "image" && "source" in part && part.source.type === "base64") {
							// Ollama expects raw base64 strings, not data URLs
							imageData.push(part.source.data)
						}
					})

					ollamaMessages.push({
						role: "user",
						content: textContent,
						images: imageData.length > 0 ? imageData : undefined,
					})
				} else if (toolResultImages.length > 0) {
					ollamaMessages.push({
						role: "user",
						content: "(see attached image from tool result)",
						images: toolResultImages,
					})
				}
			} else if (anthropicMessage.role === "assistant") {
				const { nonToolMessages, toolMessages } = splitAssistantContent(anthropicMessage.content)

				// Process non-tool messages
				let content: string = ""
				if (nonToolMessages.length > 0) {
					content = nonToolMessages
						.map((part) => {
							if (part.type === "image") {
								return "" // impossible as the assistant cannot send images
							}
							return part.text
						})
						.join("\n")
				}

				for (const tool of toolMessages) {
					toolNamesById.set(tool.id, tool.name)
				}

				// Convert tool_use blocks to Ollama tool_calls format
				const toolCalls =
					toolMessages.length > 0
						? toolMessages.map((tool) => ({
								function: {
									name: tool.name,
									arguments: tool.input as Record<string, unknown>,
								},
							}))
						: undefined

				const thinking = options?.preserveReasoning ? extractReasoningText(anthropicMessage.content) : ""

				ollamaMessages.push({
					role: "assistant",
					content,
					...(thinking ? { thinking } : {}),
					tool_calls: toolCalls,
				})
			}
		}
	}

	return ollamaMessages
}

function abortError(): Error {
	const error = new Error("Request was aborted.")
	error.name = "AbortError"
	return error
}

/**
 * Per-call AbortSignal for requests where the ollama SDK takes no signal directly:
 * non-streaming one-shot requests (`completePromptWithUsage`) and streaming request setup
 * (`createMessage` prompt-eval phase). `createOllamaFetch` reads the active call's signal
 * from async local storage without leaking it to concurrent requests and without creating
 * a separate `Ollama` client per call.
 */
const requestSignals = new AsyncLocalStorage<AbortSignal>()

/**
 * Wraps `wireCaptureFetch` to enforce `timeoutMs` via an `AbortController` timer and chain any
 * incoming `init?.signal` plus an active one-shot cancellation signal from `oneShotSignals`.
 *
 * Matching OpenAI/Anthropic SDK behavior, the timeout timer covers waiting for the HTTP response
 * headers and is cleared once `wireCaptureFetch` settles so long-running valid streams are never
 * aborted mid-generation. Signal-forwarding listeners stay active for the life of the per-request
 * signal so aborting mid-stream still closes the response body stream; they are removed on abort
 * or fetch rejection.
 */
function createOllamaFetch(timeoutMs: number): typeof fetch {
	return async (input, init) => {
		const controller = new AbortController()
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			controller.abort(new DOMException(`Ollama request timed out after ${timeoutMs}ms`, "TimeoutError"))
		}, timeoutMs)

		const signals = [init?.signal, requestSignals.getStore()].filter((s): s is AbortSignal => s != null)
		const listeners: Array<{ signal: AbortSignal; handler: () => void }> = []
		const cleanupListeners = () => {
			for (const { signal, handler } of listeners) {
				signal.removeEventListener("abort", handler)
			}
			listeners.length = 0
		}

		for (const signal of signals) {
			if (signal.aborted) {
				controller.abort(signal.reason ?? abortError())
				break
			}
			const handler = () => {
				cleanupListeners()
				controller.abort(signal.reason ?? abortError())
			}
			signal.addEventListener("abort", handler, { once: true })
			listeners.push({ signal, handler })
		}

		try {
			return await wireCaptureFetch(input, { ...init, signal: controller.signal })
		} catch (error) {
			cleanupListeners()
			if (timedOut) {
				const timeoutError = new Error(`Ollama request timed out after ${timeoutMs}ms`)
				timeoutError.name = "TimeoutError"
				throw timeoutError
			}
			throw error
		} finally {
			clearTimeout(timer)
		}
	}
}

/**
 * Waits for the ollama client's streamed answer, tied to the task's signal. The client takes
 * no signal: its answer is an iterator with abort(), which closes the HTTP connection (the
 * server stops generating). Aborting before the server answers (prompt processing) rejects at
 * once, and the late answer is aborted the moment it arrives. `unlink` drops the listener
 * once the stream is done.
 */
async function openAbortableStream<T extends { abort(): void }>(
	request: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<{ stream: T; unlink: () => void }> {
	if (!signal) {
		return { stream: await request, unlink: () => {} }
	}

	const stream = await new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			reject(abortError())
			request.then(
				(late) => late.abort(),
				() => {},
			)
		}
		if (signal.aborted) {
			onAbort()
			return
		}
		signal.addEventListener("abort", onAbort, { once: true })
		request.then(
			(answer) => {
				signal.removeEventListener("abort", onAbort)
				resolve(answer)
			},
			(error) => {
				signal.removeEventListener("abort", onAbort)
				reject(error)
			},
		)
	})

	const abortStream = () => stream.abort()
	signal.addEventListener("abort", abortStream, { once: true })
	// The signal may have fired between the answer and this line.
	if (signal.aborted) {
		abortStream()
	}
	return { stream, unlink: () => signal.removeEventListener("abort", abortStream) }
}

export class NativeOllamaHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	private client: Ollama | undefined
	/**
	 * Reference to the current in-flight async iterator (streaming chat).
	 * Used by cancelRequest() to abort the server-side generation.
	 */
	private currentStream: { abort: () => void } | undefined
	/**
	 * Active AbortControllers for non-streaming one-shot requests (`completePromptWithUsage`).
	 * The ollama SDK attaches no AbortSignal when `stream: false`, so each call gets its own
	 * controller linked via `createOllamaFetch`.
	 */
	private oneShotControllers = new Set<AbortController>()
	protected models: Record<string, ModelInfo> = {}

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options
	}

	private ensureClient(): Ollama {
		if (!this.client) {
			try {
				const clientOptions: OllamaOptions = {
					host: normalizeOllamaBaseUrl(this.options.ollamaBaseUrl),
					fetch: createOllamaFetch(this.timeoutMs),
				}

				// Add API key if provided (for Ollama cloud or authenticated instances)
				if (this.options.ollamaApiKey) {
					clientOptions.headers = {
						Authorization: `Bearer ${this.options.ollamaApiKey}`,
					}
				}

				this.client = new Ollama(clientOptions)
			} catch (error: unknown) {
				throw new Error(`Error creating Ollama client: ${getErrorMessage(error)}`)
			}
		}
		return this.client
	}

	/**
	 * Cancels the current in-flight request and optionally destroys the client.
	 * Calls abort() on the active stream iterator (if any) to stop server-side
	 * generation, aborts any in-flight one-shot completions, and optionally
	 * destroys the Ollama client to sever connections.
	 *
	 * @param destroyClient - If true, nullify the client to force reconnection.
	 */
	cancelRequest(destroyClient: boolean = false): void {
		// Abort the in-flight stream
		if (this.currentStream) {
			try {
				this.currentStream.abort()
			} catch {
				// ignore — stream may have already ended
			}
			this.currentStream = undefined
		}

		// Abort any in-flight one-shot completions (stream: false has no SDK abort handle)
		for (const controller of this.oneShotControllers) {
			try {
				controller.abort(abortError())
			} catch {
				// ignore
			}
		}
		this.oneShotControllers.clear()

		// The Ollama SDK also has a global abort() that cancels all ongoing streamed requests
		if (this.client) {
			try {
				this.client.abort()
			} catch {
				// ignore
			}
		}

		if (destroyClient) {
			this.client = undefined
		}
	}

	/**
	 * Converts OpenAI-format tools to Ollama's native tool format.
	 * This allows NativeOllamaHandler to use the same tool definitions
	 * that are passed to OpenAI-compatible providers.
	 */
	private convertToolsToOllama(tools: OpenAI.Chat.ChatCompletionTool[] | undefined): OllamaTool[] | undefined {
		if (!tools || tools.length === 0) {
			return undefined
		}

		return tools
			.filter((tool): tool is OpenAI.Chat.ChatCompletionTool & { type: "function" } => tool.type === "function")
			.map((tool) => ({
				type: tool.type,
				function: {
					name: tool.function.name,
					description: tool.function.description,
					parameters: tool.function.parameters as OllamaTool["function"]["parameters"],
				},
			}))
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const client = this.ensureClient()
		const { id: modelId, info } = await this.fetchModel()

		const ollamaMessages: Message[] = [
			{ role: "system", content: systemPrompt },
			...convertToOllamaMessages(messages, {
				preserveReasoning: Boolean(this.options.openAiPreserveReasoning),
			}),
		]

		const matcher = new TagMatcher(
			["think", "thought"],
			(chunk) =>
				({
					type: chunk.matched ? "reasoning" : "text",
					text: chunk.data,
				}) as const,
		)

		let streamErrorHandled = false
		try {
			const chatParams: ChatRequest & { stream: true } = {
				model: modelId,
				messages: ollamaMessages,
				stream: true,
				...this.requestSettings(modelId, info),
				tools: this.convertToolsToOllama(metadata?.tools),
			}
			// Create the actual API request promise, tied to the task's signal (Stop)
			const { stream, unlink } = await openAbortableStream(
				metadata?.signal
					? requestSignals.run(metadata.signal, () => client.chat(chatParams))
					: client.chat(chatParams),
				metadata?.signal,
			)

			// Store stream reference so cancelRequest() can abort it
			this.currentStream = stream

			let totalInputTokens = 0
			let totalOutputTokens = 0
			// Track tool calls across chunks (Ollama may send complete tool_calls in final chunk)
			let toolCallIndex = 0
			const turnId = crypto.randomUUID().slice(0, 8)
			let doneReason: string | undefined

			try {
				for await (const chunk of stream) {
					if (chunk.message.thinking) {
						yield { type: "reasoning", text: chunk.message.thinking }
					}

					if (typeof chunk.message.content === "string" && chunk.message.content.length > 0) {
						// Process content through matcher for reasoning detection
						for (const matcherChunk of matcher.update(chunk.message.content)) {
							yield matcherChunk
						}
					}

					// Handle tool calls - emit partial chunks for NativeToolCallParser compatibility
					if (chunk.message.tool_calls && chunk.message.tool_calls.length > 0) {
						for (const toolCall of chunk.message.tool_calls) {
							// Generate a globally unique ID for this tool call
							const toolCallId = `ollama-tool-${turnId}-${toolCallIndex}`
							yield {
								type: "tool_call_partial",
								index: toolCallIndex,
								id: toolCallId,
								name: toolCall.function.name,
								arguments: JSON.stringify(toolCall.function.arguments),
							}
							toolCallIndex++
						}
					}

					// Handle token usage if available
					if (chunk.eval_count !== undefined || chunk.prompt_eval_count !== undefined) {
						if (chunk.prompt_eval_count) {
							totalInputTokens = chunk.prompt_eval_count
						}
						if (chunk.eval_count) {
							totalOutputTokens = chunk.eval_count
						}
					}

					if (chunk.done && chunk.done_reason) {
						doneReason = chunk.done_reason
					}
				}

				// Yield any remaining content from the matcher
				for (const chunk of matcher.final()) {
					yield chunk
				}

				if (doneReason) {
					yield {
						type: "finish_reason",
						finishReason: doneReason,
					}
				}

				// Yield usage information if available
				if (totalInputTokens > 0 || totalOutputTokens > 0) {
					yield {
						type: "usage",
						inputTokens: totalInputTokens,
						outputTokens: totalOutputTokens,
					}
				}
			} catch (streamError: unknown) {
				streamErrorHandled = true
				logger.error("Error processing Ollama stream:", streamError)
				throw handleProviderError(streamError, "Ollama", {
					messageTransformer: (msg) => `Ollama stream processing error: ${msg || "Unknown error"}`,
				})
			} finally {
				this.currentStream = undefined
				unlink()
			}
		} catch (error: unknown) {
			if (streamErrorHandled) {
				throw error
			}
			// Enhance error reporting. The ollama package's ResponseError carries
			// the HTTP status in `status_code`; getApiErrorStatus reads every name.
			const statusCode = getApiErrorStatus(error)
			const errorMessage = (error instanceof Error && error.message) || "Unknown error"

			if (getErrorCode(error) === "ECONNREFUSED") {
				throw new Error(
					`Ollama service is not running at ${normalizeOllamaBaseUrl(this.options.ollamaBaseUrl)}. Please start Ollama first.`,
				)
			} else if (statusCode === 404) {
				// Keep the 404 on the thrown error as `status`.
				throw handleProviderError(error, "Ollama", {
					messageTransformer: () =>
						`Model ${this.getModel().id} not found in Ollama. Please pull the model first with: ollama pull ${this.getModel().id}`,
				})
			}

			logger.error(`Ollama API error (${statusCode || "unknown"}): ${errorMessage}`)
			// Same message, but with the ollama package's status_code carried as `status`.
			throw handleProviderError(error, "Ollama", { messageTransformer: (msg) => msg })
		}
	}

	/** `options` and `think` of a chat request, the same on the streamed and the one-shot path. */
	private requestSettings(modelId: string, info: ModelInfo): Pick<ChatRequest, "options" | "think"> {
		const options: OllamaChatOptions = {
			// The user's temperature, else the DeepSeek R1 default for deepseek-r1 and 0 otherwise.
			temperature:
				this.options.modelTemperature ??
				(modelId.toLowerCase().includes("deepseek-r1") ? DEEP_SEEK_DEFAULT_TEMPERATURE : 0),
		}
		if (this.options.ollamaNumCtx !== undefined) {
			options.num_ctx = this.options.ollamaNumCtx
		}
		if (resolveExecutionPolicy(this.options).enforceOutputTokenCap) {
			const maxTokens = getModelMaxOutputTokens({ modelId, model: info, settings: this.options })
			if (typeof maxTokens === "number" && maxTokens > 0) {
				options.num_predict = maxTokens
			}
		}

		return { options, think: this.think(info) }
	}

	/**
	 * The `think` value for the profile's reasoning settings: the chosen level, `false` when reasoning
	 * is off and the model can turn it off, the checkbox of an on/off model, else nothing (the model
	 * default). The levels are the model's own names from `/api/show`, which the SDK types narrower.
	 */
	private think(info: ModelInfo): ChatRequest["think"] {
		if (info.supportsReasoningBinary) {
			return this.options.enableReasoningEffort
		}

		const levels = info.supportsReasoningEffort
		if (!Array.isArray(levels)) {
			return undefined
		}
		if (shouldUseReasoningEffort({ model: info, settings: this.options })) {
			const chosen = this.options.reasoningEffort
			const validated =
				chosen && levels.includes(chosen)
					? chosen
					: info.reasoningEffort && levels.includes(info.reasoningEffort)
						? info.reasoningEffort
						: undefined
			return validated as ChatRequest["think"]
		}

		const off = this.options.enableReasoningEffort === false || this.options.reasoningEffort === "disable"
		return off && levels.includes("disable") ? false : undefined
	}

	async fetchModel() {
		const modelId = this.options.ollamaModelId || ""
		if (modelId && this.models[modelId]) {
			return this.getModel()
		}
		if (modelId) {
			const info = await getOllamaModelInfo(this.options.ollamaBaseUrl, this.options.ollamaApiKey, modelId)
			if (info) {
				this.models[modelId] = info
			}
			return this.getModel()
		}
		this.models = await getOllamaModels(this.options.ollamaBaseUrl, this.options.ollamaApiKey)
		return this.getModel()
	}

	override getModel(): { id: string; info: ModelInfo } {
		const models = {
			...(getModelsFromCache("ollama", normalizeOllamaBaseUrl(this.options.ollamaBaseUrl)) ?? {}),
			...this.models,
		}
		return resolveOllamaModel(this.options, models)
	}

	async completePrompt(prompt: string): Promise<string> {
		return (await this.completePromptWithUsage(prompt)).text
	}

	async completePromptWithUsage(
		prompt: string,
		options?: { signal?: AbortSignal; reasoning?: "default" | "low" },
	): Promise<CompletionResult> {
		const { controller, cleanup } = createRequestAbortController(options?.signal)
		this.oneShotControllers.add(controller)
		try {
			const client = this.ensureClient()
			const { id: modelId, info } = await this.fetchModel()
			if (controller.signal.aborted) {
				throw abortError()
			}

			const response = await requestSignals.run(controller.signal, () =>
				client.chat({
					model: modelId,
					messages: [{ role: "user", content: prompt }],
					stream: false,
					...this.requestSettings(modelId, info),
				}),
			)

			return {
				text: response.message?.content || "",
				usage: ollamaCompletionUsage(response),
			}
		} catch (error) {
			throw handleProviderError(error, "Ollama")
		} finally {
			this.oneShotControllers.delete(controller)
			cleanup()
		}
	}
}

/**
 * The `{ id, info }` that `NativeOllamaHandler.getModel()` reports for the
 * given model list (the handler's fetched list), without building a handler.
 */
export function resolveOllamaModel(
	options: ApiHandlerOptions,
	models: Record<string, ModelInfo> = {},
): { id: string; info: ModelInfo } {
	const modelId = options.ollamaModelId || ""
	const baseInfo = models[modelId] || openAiModelInfoSaneDefaults
	const info: ModelInfo =
		typeof options.ollamaNumCtx === "number" && options.ollamaNumCtx > 0
			? {
					...baseInfo,
					contextWindow: options.ollamaNumCtx,
					...(typeof baseInfo.maxTokens === "number" && baseInfo.maxTokens > options.ollamaNumCtx
						? { maxTokens: options.ollamaNumCtx }
						: {}),
				}
			: baseInfo
	return {
		id: modelId,
		info: options.openAiPreserveReasoning ? { ...info, preserveReasoning: true } : info,
	}
}
