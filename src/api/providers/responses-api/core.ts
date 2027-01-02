import { type ModelInfo, type ServiceTier, ApiProviderError } from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import type { ApiStream, ApiStreamUsageChunk } from "../../transform/stream"
import { handleProviderError } from "../utils/error-handler"
import { isSdkUnusableError } from "../utils/responses-sse-fallback"
import { createRequestAbortController, type RequestAbortHandle } from "../utils/request-abort"
import { getApiRequestTimeout } from "../utils/timeout-config"
import { wireCaptureFetch } from "../utils/wire-capture"

/**
 * The token counts of one usage report, as read from the Responses API usage block.
 */
export interface ResponsesApiUsageTokens {
	/** Total input, cache reads and writes included. */
	inputTokens: number
	outputTokens: number
	cacheWriteTokens: number
	cacheReadTokens: number
}

/**
 * The texts a handler shows for failures of the fetch fallback and of the SSE stream.
 * OpenAI Native has English texts, Codex translated ones.
 */
export interface ResponsesApiErrorTexts {
	/** A refused request, by HTTP status; the server's reason is appended. */
	httpError(status: number): string
	noResponseBody: string
	/**
	 * Words every text of this handler contains. A fallback error whose message contains
	 * them is already the handler's own text and is not wrapped a second time.
	 */
	ownTextMarker: string
	connectionFailed(message: string): string
	unexpectedConnectionError: string
	/** An `error` event in the stream. */
	streamErrorEvent(message: string): string
	/** A `response.failed` event in the stream. */
	responseFailed(message: string): string
	streamProcessingError(message: string): string
	unexpectedStreamError: string
}

export interface ResponsesApiCoreOptions {
	providerName: string
	texts: ResponsesApiErrorTexts
	/**
	 * The price of one usage report. `serviceTier` is the tier the server says it used, when
	 * it says so. Returning undefined leaves `totalCost` out of the usage chunk, so the task
	 * prices the tokens itself.
	 */
	totalCost(
		tokens: ResponsesApiUsageTokens,
		info: ModelInfo,
		serviceTier: ServiceTier | undefined,
	): number | undefined
}

export interface ResponsesApiFallbackRequest {
	url: string
	/** Sent after Content-Type; they carry the authorization. */
	headers: Record<string, string>
	body: unknown
}

export interface ResponsesApiStreamParams {
	body: unknown
	modelId: string
	info: ModelInfo
	/** The task's signal for this request (metadata.signal); Stop aborts it. */
	signal?: AbortSignal
	/** Per-call state created by {@link ResponsesApiCore.createState}. When omitted, a fresh state is used. */
	state?: ResponsesApiStreamState
	/** Starts the request through the openai SDK. */
	openSdkStream(body: unknown, signal: AbortSignal): Promise<unknown>
	/** The same request for a plain fetch, used only when the SDK cannot be used at all. */
	fallbackRequest(): Promise<ResponsesApiFallbackRequest>
}

/**
 * Mutable per-stream state kept out of `ResponsesApiCore` so overlapping requests
 * (foreground + background/one-shot) never clobber each other.
 */
export interface ResponsesApiStreamState {
	lastServiceTier: ServiceTier | undefined
	lastResponseOutput: any[] | undefined
	lastResponseId: string | undefined
	openToolCalls: Map<string | number, { callId: string; itemId?: string; name?: string; index: number }>
	nextToolCallIndex: number
	pendingToolCallId: string | undefined
	pendingToolCallName: string | undefined
	sawTextOutput: boolean
	sawTextDelta: boolean
	sawRefusal: boolean
	streamedToolCallIds: Set<string>
	sawSdkEventInResponse: boolean
}

function createStreamState(): ResponsesApiStreamState {
	return {
		lastServiceTier: undefined,
		lastResponseOutput: undefined,
		lastResponseId: undefined,
		openToolCalls: new Map(),
		nextToolCallIndex: 0,
		pendingToolCallId: undefined,
		pendingToolCallName: undefined,
		sawTextOutput: false,
		sawTextDelta: false,
		sawRefusal: false,
		streamedToolCallIds: new Set(),
		sawSdkEventInResponse: false,
	}
}

/**
 * Event types the shared processor ({@link ResponsesApiCore.processEvent}) handles. The SSE
 * fallback hands them to it; other events get the fallback-only handling.
 */
const PROCESSED_EVENT_TYPES = new Set<string>([
	"response.text.delta",
	"response.output_text.delta",
	"response.text.done",
	"response.output_text.done",
	"response.content_part.added",
	"response.content_part.done",
	"response.reasoning.delta",
	"response.reasoning_text.delta",
	"response.reasoning_summary.delta",
	"response.reasoning_summary_text.delta",
	"response.refusal.delta",
	"response.refusal.done",
	"response.output_item.added",
	"response.output_item.done",
	"response.done",
	"response.completed",
	"response.incomplete",
	"response.failed",
	"response.tool_call_arguments.delta",
	"response.function_call_arguments.delta",
	"response.tool_call_arguments.done",
	"response.function_call_arguments.done",
])

/**
 * Status events of the SSE fallback that carry nothing to show. Without the list their
 * fields (for example `item.text`) would be taken for answer text by the fallbacks below.
 */
const IGNORED_SSE_EVENT_TYPES = new Set<string>([
	"response.reasoning.done",
	"response.reasoning_text.done",
	"response.reasoning_summary.done",
	"response.reasoning_summary_text.done",
	"response.audio.delta",
	"response.audio.done",
	"response.audio_transcript.done",
	"response.mcp_call_arguments.delta",
	"response.mcp_call_arguments.done",
	"response.mcp_call.in_progress",
	"response.mcp_call.completed",
	"response.mcp_call.failed",
	"response.mcp_list_tools.in_progress",
	"response.mcp_list_tools.completed",
	"response.mcp_list_tools.failed",
	"response.web_search_call.searching",
	"response.web_search_call.in_progress",
	"response.web_search_call.completed",
	"response.code_interpreter_call_code.delta",
	"response.code_interpreter_call_code.done",
	"response.code_interpreter_call.interpreting",
	"response.code_interpreter_call.in_progress",
	"response.code_interpreter_call.completed",
	"response.file_search_call.searching",
	"response.file_search_call.in_progress",
	"response.file_search_call.completed",
	"response.image_gen_call.generating",
	"response.image_gen_call.in_progress",
	"response.image_gen_call.partial_image",
	"response.image_gen_call.completed",
	"response.computer_tool_call.output_item",
	"response.computer_tool_call.output_screenshot",
	"response.output_text_annotation.added",
	"response.text_annotation.added",
	"response.queued",
	"response.in_progress",
	"response.created",
])

/**
 * A refusal is streamed as text so the chat shows why the model declined. Codex's one-shot
 * completion recognizes (and drops) refusals by this prefix.
 */
export const REFUSAL_TEXT_PREFIX = "[Refusal] "

/**
 * The OpenAI Responses API plumbing shared by the handlers that speak it: the event
 * processor, the SSE parser of the fetch fallback, the usage normalizer and the
 * SDK-then-fetch request flow. It keeps the state of the response being streamed (the
 * output items, the response id, the tool call whose arguments are streaming) and the
 * abort controller of the request in flight.
 *
 * Handlers keep what differs: authentication (Codex refreshes an OAuth token and retries),
 * the request body settings and the price of the tokens (OpenAI Native's service tiers).
 */
export class ResponsesApiCore {
	private state: ResponsesApiStreamState = createStreamState()
	private lastCompletedResponseOutput: any[] | undefined
	private lastCompletedResponseId: string | undefined
	private readonly activeControllers = new Set<AbortController>()
	private readonly controllerCleanups = new WeakMap<AbortController, () => void>()

	constructor(private readonly options: ResponsesApiCoreOptions) {}

	/** Creates an isolated state object for one request. */
	createState(): ResponsesApiStreamState {
		return createStreamState()
	}

	/** Clears published response metadata at the start of a foreground turn without resetting active stream state. */
	clearResponseMetadata(): void {
		this.lastCompletedResponseOutput = undefined
		this.lastCompletedResponseId = undefined
	}

	/** Publishes the completed response metadata from a foreground request. */
	recordResponseMetadata(state: ResponsesApiStreamState): void {
		this.lastCompletedResponseOutput = state.lastResponseOutput
		this.lastCompletedResponseId = state.lastResponseId
	}

	/** Forgets the previous response. Call once per message, before the first attempt. */
	startResponse(): void {
		this.state = createStreamState()
		this.lastCompletedResponseOutput = undefined
		this.lastCompletedResponseId = undefined
	}

	get sawSdkEvent(): boolean {
		return this.state.sawSdkEventInResponse
	}

	getResponseId(): string | undefined {
		return this.lastCompletedResponseId ?? this.state.lastResponseId
	}

	/** The output items of the last response as its final event carried them (none before that event). */
	getResponseOutput(): any[] {
		return this.lastCompletedResponseOutput ?? this.state.lastResponseOutput ?? []
	}

	/**
	 * The encrypted_content and id of the first reasoning item of the last response: the
	 * minimal data needed to continue the conversation statelessly.
	 */
	getEncryptedContent(): { encrypted_content: string; id?: string } | undefined {
		const output = this.lastCompletedResponseOutput ?? this.state.lastResponseOutput
		if (!output) return undefined

		const reasoningItem = output.find((item) => item.type === "reasoning" && item.encrypted_content)
		if (!reasoningItem?.encrypted_content) return undefined

		return {
			encrypted_content: reasoningItem.encrypted_content,
			...(reasoningItem.id ? { id: reasoningItem.id } : {}),
		}
	}

	/**
	 * Registers the abort controller of a new request (the one `cancel` aborts). It also
	 * aborts with the task's signal, which stays with this request even when another request
	 * of the same handler registers its own controller.
	 */
	openRequest(taskSignal?: AbortSignal): AbortController {
		const { controller, cleanup } = createRequestAbortController(taskSignal)
		this.activeControllers.add(controller)
		this.controllerCleanups.set(controller, cleanup)
		return controller
	}

	/** Releases the abort controller and its task-signal listener. */
	closeRequest(controller?: AbortController | RequestAbortHandle): void {
		const target = controller && "controller" in controller ? controller.controller : controller
		if (target) {
			this.activeControllers.delete(target)
			this.controllerCleanups.get(target)?.()
			this.controllerCleanups.delete(target)
			return
		}
		for (const active of this.activeControllers) {
			this.controllerCleanups.get(active)?.()
			this.controllerCleanups.delete(active)
		}
		this.activeControllers.clear()
	}

	/** Cancels all requests in flight (the Stop button). */
	cancel(): void {
		const controllers = [...this.activeControllers]
		this.activeControllers.clear()
		for (const controller of controllers) {
			controller.abort()
			this.controllerCleanups.get(controller)?.()
			this.controllerCleanups.delete(controller)
		}
	}

	/** Reads a Responses API usage block (Chat Completions and Anthropic names accepted). */
	normalizeUsage(
		usage: any,
		info: ModelInfo,
		state: ResponsesApiStreamState = this.state,
	): ApiStreamUsageChunk | undefined {
		if (!usage) return undefined

		const inputDetails = usage.input_tokens_details ?? usage.prompt_tokens_details

		const cachedFromDetails = typeof inputDetails?.cached_tokens === "number" ? inputDetails.cached_tokens : 0
		const missFromDetails = typeof inputDetails?.cache_miss_tokens === "number" ? inputDetails.cache_miss_tokens : 0
		// GPT-5.6+ report billed cache writes only here (1.25x input rate).
		const writesFromDetails =
			typeof inputDetails?.cache_write_tokens === "number" ? inputDetails.cache_write_tokens : 0

		// Derive the input total from the details when it is missing.
		let totalInputTokens = usage.input_tokens ?? usage.prompt_tokens ?? 0
		if (
			totalInputTokens === 0 &&
			inputDetails &&
			(cachedFromDetails > 0 || missFromDetails > 0 || writesFromDetails > 0)
		) {
			totalInputTokens = cachedFromDetails + missFromDetails + writesFromDetails
		}

		const totalOutputTokens = usage.output_tokens ?? usage.completion_tokens ?? 0

		// Cache misses are part of the input, not writes, so they never count as writes.
		const cacheWriteTokens = usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? writesFromDetails
		const cacheReadTokens =
			usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cached_tokens ?? cachedFromDetails ?? 0

		const totalCost = this.options.totalCost(
			{ inputTokens: totalInputTokens, outputTokens: totalOutputTokens, cacheWriteTokens, cacheReadTokens },
			info,
			state.lastServiceTier,
		)

		const reasoningTokens =
			typeof usage.output_tokens_details?.reasoning_tokens === "number"
				? usage.output_tokens_details.reasoning_tokens
				: undefined

		return {
			type: "usage",
			// Total input, so the context length stays right.
			inputTokens: totalInputTokens,
			outputTokens: totalOutputTokens,
			cacheWriteTokens,
			cacheReadTokens,
			...(typeof reasoningTokens === "number" ? { reasoningTokens } : {}),
			...(typeof totalCost === "number" ? { totalCost } : {}),
		}
	}

	/**
	 * Sends the request through the openai SDK and streams its events. Only when the SDK
	 * cannot be used at all (see isSdkUnusableError) is the same request sent once more
	 * through a plain fetch; never after the request was cancelled or the stream produced an
	 * event, and never when the server answered (DEF-C44).
	 */
	async *streamRequest(params: ResponsesApiStreamParams): ApiStream {
		const abortController = this.openRequest(params.signal)
		const state = params.state ?? createStreamState()

		try {
			try {
				const stream = await params.openSdkStream(params.body, abortController.signal)

				if (
					typeof (stream as Partial<AsyncIterable<unknown>> | null | undefined)?.[Symbol.asyncIterator] !==
					"function"
				) {
					throw new Error(
						"OpenAI SDK did not return an AsyncIterable for Responses API streaming. Falling back to SSE.",
					)
				}

				for await (const event of stream as AsyncIterable<any>) {
					if (abortController.signal.aborted) {
						break
					}

					// Set before the event is processed: a throw from processing must not
					// replay the request either.
					state.sawSdkEventInResponse = true

					yield* this.processEvent(event, params.info, state)
				}
			} catch (sdkErr) {
				if (abortController.signal.aborted || state.sawSdkEventInResponse || !isSdkUnusableError(sdkErr)) {
					throw sdkErr
				}
				yield* this.fetchSse(
					await params.fallbackRequest(),
					params.modelId,
					params.info,
					abortController.signal,
					state,
				)
			}
		} finally {
			this.closeRequest(abortController)
		}
	}

	/** The plain-fetch fallback: sends the request and parses the SSE answer. */
	private async *fetchSse(
		request: ResponsesApiFallbackRequest,
		modelId: string,
		info: ModelInfo,
		signal: AbortSignal,
		state: ResponsesApiStreamState,
	): ApiStream {
		const { texts, providerName } = this.options

		const timeoutMs = getApiRequestTimeout()
		const { controller: fetchController, cleanup: cleanupFetchAbort } = createRequestAbortController(signal)
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			fetchController.abort(
				new DOMException(`Responses API request timed out after ${timeoutMs}ms`, "TimeoutError"),
			)
		}, timeoutMs)

		try {
			let response: Response
			try {
				response = await wireCaptureFetch(request.url, {
					method: "POST",
					headers: { "Content-Type": "application/json", ...request.headers },
					body: JSON.stringify(request.body),
					signal: fetchController.signal,
				})
			} catch (fetchErr) {
				if (timedOut) {
					const timeoutError = new Error(`Responses API request timed out after ${timeoutMs}ms`)
					timeoutError.name = "TimeoutError"
					throw timeoutError
				}
				throw fetchErr
			} finally {
				clearTimeout(timer)
			}

			if (!response.ok) {
				const errorText = await response.text()

				let errorDetails = ""
				try {
					const errorJson = JSON.parse(errorText)
					errorDetails = errorJson.error?.message || errorJson.message || errorJson.detail || errorText
				} catch {
					errorDetails = errorText
				}

				let errorMessage = texts.httpError(response.status)
				if (errorDetails) {
					errorMessage += ` - ${errorDetails}`
				}

				// The status travels on the error for the retry loop and the background-model fallback.
				throw Object.assign(new Error(errorMessage), { status: response.status })
			}

			if (!response.body) {
				throw new Error(texts.noResponseBody)
			}

			yield* this.readSse(response.body, modelId, info, signal, state)
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			TelemetryService.instance.captureException(
				new ApiProviderError(errorMessage, providerName, modelId, "createMessage"),
			)

			// Already this handler's own text.
			if (error instanceof Error && error.message.includes(texts.ownTextMarker)) {
				throw error
			}
			// Otherwise wrapped with context, keeping the HTTP status.
			throw handleProviderError(error, providerName, {
				messageTransformer: (msg) =>
					error instanceof Error ? texts.connectionFailed(msg) : texts.unexpectedConnectionError,
			})
		} finally {
			cleanupFetchAbort()
		}
	}

	/** Parses an SSE body (`data:` lines of JSON events, or bare JSON lines) into chunks. */
	private async *readSse(
		body: ReadableStream<Uint8Array>,
		modelId: string,
		info: ModelInfo,
		signal: AbortSignal,
		state: ResponsesApiStreamState,
	): ApiStream {
		const { texts, providerName } = this.options
		const reader = body.getReader()
		const decoder = new TextDecoder()
		let buffer = ""

		try {
			while (true) {
				if (signal.aborted) {
					break
				}

				const { done, value } = await reader.read()
				if (done) break

				buffer += decoder.decode(value, { stream: true })
				const lines = buffer.split("\n")
				buffer = lines.pop() || ""

				for (const line of lines) {
					if (line.startsWith("data: ")) {
						const data = line.slice(6).trim()
						if (data === "[DONE]") {
							continue
						}

						let parsed: any
						try {
							parsed = JSON.parse(data)
						} catch {
							// Not JSON: skipped.
							continue
						}
						yield* this.processSseEvent(parsed, info, state)
					} else if (line.trim() && !line.startsWith(":")) {
						// A bare JSON line: take its text from the usual places.
						try {
							const parsed = JSON.parse(line)
							if (parsed.content || parsed.text || parsed.message) {
								state.sawTextOutput = true
								yield { type: "text", text: parsed.content || parsed.text || parsed.message }
							}
						} catch {
							// Not JSON: ignored.
						}
					}
				}
			}
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			TelemetryService.instance.captureException(
				new ApiProviderError(errorMessage, providerName, modelId, "createMessage"),
			)

			throw handleProviderError(error, providerName, {
				messageTransformer: (msg) =>
					error instanceof Error ? texts.streamProcessingError(msg) : texts.unexpectedStreamError,
			})
		} finally {
			reader.releaseLock()
		}
	}

	/** One event of the SSE fallback. */
	private async *processSseEvent(parsed: any, info: ModelInfo, state: ResponsesApiStreamState): ApiStream {
		const { texts } = this.options

		this.captureResponse(parsed, state)

		if (parsed?.type && PROCESSED_EVENT_TYPES.has(parsed.type)) {
			yield* this.processEvent(parsed, info, state)
			return
		}

		// A complete (non-streaming) response in one event.
		if (parsed.response && Array.isArray(parsed.response.output)) {
			for (const outputItem of parsed.response.output) {
				if (outputItem.type === "text" && outputItem.content) {
					for (const content of outputItem.content) {
						if (content.type === "text" && content.text) {
							state.sawTextOutput = true
							yield { type: "text", text: content.text }
						}
					}
				}
				if (outputItem.type === "reasoning" && Array.isArray(outputItem.summary)) {
					for (const summary of outputItem.summary) {
						if (summary?.type === "summary_text" && typeof summary.text === "string") {
							yield { type: "reasoning", text: summary.text }
						}
					}
				}
			}
			if (parsed.response.usage) {
				const usageData = this.normalizeUsage(parsed.response.usage, info, state)
				if (usageData) {
					yield usageData
				}
			}
			return
		}

		if (parsed.type === "response.audio_transcript.delta") {
			if (parsed.delta) {
				state.sawTextOutput = true
				yield { type: "text", text: parsed.delta }
			}
			return
		}

		if (parsed.type === "response.error" || parsed.type === "error") {
			if (parsed.error || parsed.message) {
				throw new Error(texts.streamErrorEvent(parsed.error?.message || parsed.message || "Unknown error"))
			}
			return
		}

		if (IGNORED_SSE_EVENT_TYPES.has(parsed.type)) {
			return
		}

		// Fallbacks for older formats or unexpected events.
		if (parsed.choices?.[0]?.delta?.content) {
			state.sawTextOutput = true
			yield { type: "text", text: parsed.choices[0].delta.content }
		} else if (parsed.item && typeof parsed.item.text === "string" && parsed.item.text.length > 0) {
			state.sawTextOutput = true
			yield { type: "text", text: parsed.item.text }
		} else if (parsed.usage) {
			const usageData = this.normalizeUsage(parsed.usage, info, state)
			if (usageData) {
				yield usageData
			}
		}
	}

	/** Keeps the service tier, output items and id a response event carries. */
	private captureResponse(event: any, state: ResponsesApiStreamState): void {
		if (event?.response?.service_tier) {
			// OpenAI may report the Fast tier as "fast"; the model tables name it "priority".
			const tier = event.response.service_tier
			state.lastServiceTier = (tier === "fast" ? "priority" : tier) as ServiceTier
		}
		if (event?.response?.output && Array.isArray(event.response.output)) {
			state.lastResponseOutput = event.response.output
		}
		if (event?.response?.id) {
			state.lastResponseId = event.response.id as string
		}
	}

	/**
	 * Turns one Responses API event into chunks. Text can arrive as deltas, as done events,
	 * as content parts, as output items or only in the final response; each later form is
	 * used only when no earlier one produced text, so nothing is shown twice.
	 */
	async *processEvent(event: any, info: ModelInfo, state: ResponsesApiStreamState = this.state): ApiStream {
		this.captureResponse(event, state)

		// The error code stays on the thrown error for the handler (ChatGPT plan usage codes).
		if (event?.type === "response.failed") {
			const error = event.response?.error
			throw Object.assign(new Error(this.options.texts.responseFailed(error?.message ?? "Unknown failure")), {
				code: error?.code,
			})
		}

		if (event?.type === "response.text.delta" || event?.type === "response.output_text.delta") {
			if (event?.delta) {
				state.sawTextDelta = true
				state.sawTextOutput = true
				yield { type: "text", text: event.delta }
			}
			return
		}

		// Done-only text, for variants that skip the delta events.
		if (event?.type === "response.text.done" || event?.type === "response.output_text.done") {
			const doneText =
				typeof event?.text === "string"
					? event.text
					: typeof event?.output_text === "string"
						? event.output_text
						: typeof event?.delta === "string"
							? event.delta
							: undefined
			if (!state.sawTextOutput && doneText) {
				state.sawTextOutput = true
				yield { type: "text", text: doneText }
			}
			return
		}

		// Content-part text, for structured streaming payloads.
		if (event?.type === "response.content_part.added" || event?.type === "response.content_part.done") {
			const part = event?.part
			if (
				!state.sawTextDelta &&
				(part?.type === "text" || part?.type === "output_text") &&
				(typeof part?.text === "string" || typeof part?.text?.value === "string")
			) {
				const partText = typeof part.text === "string" ? part.text : part.text.value
				if (partText) {
					state.sawTextOutput = true
					yield { type: "text", text: partText }
				}
			}
			return
		}

		if (
			event?.type === "response.reasoning.delta" ||
			event?.type === "response.reasoning_text.delta" ||
			event?.type === "response.reasoning_summary.delta" ||
			event?.type === "response.reasoning_summary_text.delta"
		) {
			if (event?.delta) {
				yield { type: "reasoning", text: event.delta }
			}
			return
		}

		if (event?.type === "response.refusal.done") {
			state.sawRefusal = false
			return
		}

		if (event?.type === "response.refusal.delta") {
			if (event?.delta) {
				state.sawTextOutput = true
				const prefix = state.sawRefusal ? "" : REFUSAL_TEXT_PREFIX
				state.sawRefusal = true
				yield { type: "text", text: `${prefix}${event.delta}` }
			}
			return
		}

		if (
			event?.type === "response.tool_call_arguments.delta" ||
			event?.type === "response.function_call_arguments.delta"
		) {
			const explicitCallId = event.call_id || event.tool_call_id
			const lookupId = explicitCallId || event.id
			const tracked =
				(typeof event.item_id === "string" ? state.openToolCalls.get(event.item_id) : undefined) ??
				(typeof event.output_index === "number" ? state.openToolCalls.get(event.output_index) : undefined) ??
				(typeof lookupId === "string" ? state.openToolCalls.get(lookupId) : undefined)
			// Prefer tracked.callId over event.id so a delta sending id: "fc_..." alongside
			// item_id does not swap in an item ID for the tool call_id.
			const callId = explicitCallId || tracked?.callId || event.id || state.pendingToolCallId
			const name = event.name || event.function_name || tracked?.name || state.pendingToolCallName
			const index =
				event.index ?? tracked?.index ?? (typeof event.output_index === "number" ? event.output_index : 0)
			const args = event.delta || event.arguments

			// NativeToolCallParser needs a name to start a call: no incomplete partials.
			if (typeof callId === "string" && callId.length > 0 && typeof name === "string" && name.length > 0) {
				state.streamedToolCallIds.add(callId)
				if (tracked?.itemId) {
					state.streamedToolCallIds.add(tracked.itemId)
				}
				if (typeof event.item_id === "string" && event.item_id.length > 0) {
					state.streamedToolCallIds.add(event.item_id)
				}
				yield {
					type: "tool_call_partial",
					index,
					id: callId,
					name,
					arguments: typeof args === "string" ? args : "",
				}
			}
			return
		}

		// NativeToolCallParser completes streamed calls itself.
		if (
			event?.type === "response.tool_call_arguments.done" ||
			event?.type === "response.function_call_arguments.done"
		) {
			return
		}

		if (event?.type === "response.output_item.added" || event?.type === "response.output_item.done") {
			const item = event?.item
			if (item) {
				// Remember the tool identity so the argument deltas that follow can be attributed.
				if (item.type === "function_call" || item.type === "tool_call") {
					const callId = item.call_id || item.tool_call_id || item.id
					const itemId = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined
					const outputIndex = typeof event.output_index === "number" ? event.output_index : undefined
					const name = item.name || item.function?.name || item.function_name
					if (typeof callId === "string" && callId.length > 0) {
						const existing =
							(itemId ? state.openToolCalls.get(itemId) : undefined) ??
							(outputIndex !== undefined ? state.openToolCalls.get(outputIndex) : undefined) ??
							state.openToolCalls.get(callId)
						const entry = existing ?? {
							callId,
							itemId,
							name: typeof name === "string" ? name : undefined,
							index: outputIndex ?? state.nextToolCallIndex++,
						}
						if (typeof name === "string" && name.length > 0) {
							entry.name = name
						}
						if (itemId) {
							entry.itemId = itemId
							state.openToolCalls.set(itemId, entry)
						}
						if (outputIndex !== undefined) {
							state.openToolCalls.set(outputIndex, entry)
						}
						state.openToolCalls.set(callId, entry)
						state.pendingToolCallId = entry.callId
						state.pendingToolCallName = entry.name
					}
				}

				if (event.type === "response.output_item.added") {
					if ((item.type === "text" || item.type === "output_text") && item.text) {
						state.sawTextOutput = true
						yield { type: "text", text: item.text }
					} else if (item.type === "reasoning" && item.text) {
						yield { type: "reasoning", text: item.text }
					} else if (item.type === "message" && Array.isArray(item.content)) {
						for (const content of item.content) {
							// Some implementations send 'text', others 'output_text'.
							if ((content?.type === "text" || content?.type === "output_text") && content?.text) {
								state.sawTextOutput = true
								yield { type: "text", text: content.text }
							}
						}
					}
				} else if (item.type === "function_call" || item.type === "tool_call") {
					const callId = item.call_id || item.tool_call_id || item.id
					const itemId = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined
					const argsRaw = item.arguments || item.function?.arguments || item.input
					const args =
						typeof argsRaw === "string"
							? argsRaw
							: argsRaw && typeof argsRaw === "object"
								? JSON.stringify(argsRaw)
								: ""

					// For models that send a function call only complete, in output_item.done.
					// A call already streamed as partials is not emitted again (it would run twice).
					const alreadyStreamed =
						state.streamedToolCallIds.has(callId) ||
						(itemId ? state.streamedToolCallIds.has(itemId) : false)
					const name = item.name || item.function?.name || item.function_name
					if (
						typeof callId === "string" &&
						callId.length > 0 &&
						typeof name === "string" &&
						name.length > 0 &&
						!alreadyStreamed
					) {
						state.streamedToolCallIds.add(callId)
						if (itemId) {
							state.streamedToolCallIds.add(itemId)
						}
						yield { type: "tool_call", id: callId, name, arguments: args }
					}
				} else if (!state.sawTextOutput) {
					// Some models send the assistant text only in the done event.
					if ((item.type === "text" || item.type === "output_text") && item.text) {
						state.sawTextOutput = true
						yield { type: "text", text: item.text }
					} else if (item.type === "message" && Array.isArray(item.content)) {
						for (const content of item.content) {
							if ((content?.type === "text" || content?.type === "output_text") && content?.text) {
								state.sawTextOutput = true
								yield { type: "text", text: content.text }
							}
						}
					}
				}
			}
			return
		}

		if (
			event?.type === "response.done" ||
			event?.type === "response.completed" ||
			event?.type === "response.incomplete"
		) {
			// Some variants send the assistant text only in the final payload.
			if (!state.sawTextOutput && Array.isArray(event?.response?.output)) {
				for (const outputItem of event.response.output) {
					if ((outputItem?.type === "text" || outputItem?.type === "output_text") && outputItem?.text) {
						state.sawTextOutput = true
						yield { type: "text", text: outputItem.text }
						continue
					}

					if (outputItem?.type === "message" && Array.isArray(outputItem.content)) {
						for (const content of outputItem.content) {
							if ((content?.type === "text" || content?.type === "output_text") && content?.text) {
								state.sawTextOutput = true
								yield { type: "text", text: content.text }
							}
						}
					}
				}
			}

			const incompleteReason =
				event?.type === "response.incomplete" || event?.response?.status === "incomplete"
					? event?.response?.incomplete_details?.reason
					: undefined
			if (incompleteReason !== undefined || event?.type === "response.incomplete") {
				const finishReason =
					incompleteReason === "max_output_tokens"
						? "length"
						: typeof incompleteReason === "string" && incompleteReason.length > 0
							? incompleteReason
							: "incomplete"
				yield { type: "finish_reason", finishReason }
			} else if (typeof event?.response?.finish_reason === "string") {
				yield { type: "finish_reason", finishReason: event.response.finish_reason }
			} else {
				const isToolCallItem = (item: unknown): boolean => {
					if (typeof item !== "object" || item === null || !("type" in item)) {
						return false
					}
					const { type } = item as { type?: unknown }
					return type === "function_call" || type === "tool_call"
				}
				const hasToolCall =
					state.streamedToolCallIds.size > 0 ||
					(Array.isArray(event?.response?.output) && event.response.output.some(isToolCallItem))
				yield { type: "finish_reason", finishReason: hasToolCall ? "tool_calls" : "stop" }
			}

			const usageData = this.normalizeUsage(event?.response?.usage || event?.usage || undefined, info, state)
			if (usageData) {
				yield usageData
			}
			return
		}

		// Fallbacks for older formats or unexpected objects.
		if (event?.choices?.[0]?.delta?.content) {
			state.sawTextDelta = true
			state.sawTextOutput = true
			yield { type: "text", text: event.choices[0].delta.content }
			return
		}

		if (event?.usage) {
			const usageData = this.normalizeUsage(event.usage, info, state)
			if (usageData) {
				yield usageData
			}
		}
	}
}
