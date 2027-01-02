// Focused regression tests for Wave 1 provider reliability fixes.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import axios from "axios"

import { openAiCompletionUsage, openAiUsageChunk, responsesApiCompletionUsage } from "../utils/completion-usage"
import { CONTROL_REQUEST_TIMEOUT_MS } from "../utils/timeout-config"
import { REFUSAL_TEXT_PREFIX, ResponsesApiCore } from "../responses-api/core"
import { buildO3StreamingRequestParams } from "../openai-compat/o3Family"
import { processBedrockStream } from "../bedrock/stream"
import { getOpenRouterModels, getOpenRouterModelEndpoints } from "../fetchers/openrouter"
import { getDeepSeekModels } from "../fetchers/deepseek"
import { getLiteLLMModels } from "../fetchers/litellm"
import { GeminiHandler } from "../gemini"
import { OpenAiNativeHandler } from "../openai-native"
import { AwsBedrockHandler } from "../bedrock"
import { RouterProvider } from "../router-provider"

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: { instance: { captureException: vi.fn(), captureEvent: vi.fn() } },
}))

vi.mock("../../../utils/logging", () => ({
	logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}))

const mockModelInfo = {
	maxTokens: 4096,
	contextWindow: 100_000,
	supportsImages: false,
	supportsPromptCache: false,
	inputPrice: 0,
	outputPrice: 0,
}

function createCore() {
	return new ResponsesApiCore({
		providerName: "Test",
		texts: {
			httpError: (s) => `HTTP ${s}`,
			noResponseBody: "No body",
			ownTextMarker: "Test",
			connectionFailed: (m) => `conn ${m}`,
			unexpectedConnectionError: "unexpected conn",
			streamErrorEvent: (m) => `stream ${m}`,
			responseFailed: (m) => `Response failed: ${m}`,
			streamProcessingError: (m) => `proc ${m}`,
			unexpectedStreamError: "unexpected proc",
		},
		totalCost: () => undefined,
	})
}

function throwingStream(error: unknown): AsyncIterable<never> {
	return {
		[Symbol.asyncIterator]() {
			return {
				next: () => Promise.reject(error),
			}
		},
	}
}

async function collect(stream: AsyncIterable<any>) {
	const chunks: any[] = []
	for await (const chunk of stream) {
		chunks.push(chunk)
	}
	return chunks
}

describe("Wave 1 provider reliability regressions", () => {
	beforeEach(() => {
		vi.restoreAllMocks()
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	describe("completion-usage helpers", () => {
		it("extracts cache_write_tokens in responsesApiCompletionUsage", () => {
			expect(
				responsesApiCompletionUsage({
					input_tokens: 100,
					output_tokens: 20,
					input_tokens_details: { cached_tokens: 30, cache_write_tokens: 40 },
				}),
			).toEqual({
				inputTokens: 100,
				outputTokens: 20,
				cacheReadTokens: 30,
				cacheWriteTokens: 40,
			})
		})

		it("sums upstream_inference_cost in openAiCompletionUsage", () => {
			expect(
				openAiCompletionUsage({
					prompt_tokens: 10,
					completion_tokens: 5,
					cost: 0.01,
					cost_details: { upstream_inference_cost: 0.02 },
				}),
			).toEqual({
				inputTokens: 10,
				outputTokens: 5,
				totalCost: 0.03,
			})
		})

		it("omits totalCost in openAiUsageChunk when billedCost is true and no cost field exists", () => {
			const chunk = openAiUsageChunk({ prompt_tokens: 10, completion_tokens: 5 }, { billedCost: true })
			expect(chunk).not.toHaveProperty("totalCost")
		})
	})

	describe("ResponsesApiCore", () => {
		it("tracks parallel tool calls by item_id/output_index without colliding on index 0 and deduplicates done", async () => {
			const core = createCore()
			core.startResponse()
			const events = [
				{
					type: "response.output_item.added",
					output_index: 1,
					item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file" },
				},
				{
					type: "response.output_item.added",
					output_index: 2,
					item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "list_files" },
				},
				{
					type: "response.function_call_arguments.delta",
					item_id: "fc_1",
					output_index: 1,
					delta: '{"path":"a"}',
				},
				{
					type: "response.function_call_arguments.delta",
					item_id: "fc_2",
					output_index: 2,
					delta: '{"dir":"."}',
				},
				{
					type: "response.output_item.done",
					output_index: 1,
					item: {
						type: "function_call",
						id: "fc_1",
						call_id: "call_1",
						name: "read_file",
						arguments: '{"path":"a"}',
					},
				},
				{
					type: "response.output_item.done",
					output_index: 2,
					item: {
						type: "function_call",
						id: "fc_2",
						call_id: "call_2",
						name: "list_files",
						arguments: '{"dir":"."}',
					},
				},
			]
			const out: any[] = []
			for (const e of events) {
				out.push(...(await collect(core.processEvent(e, mockModelInfo))))
			}
			expect(out).toEqual([
				{ type: "tool_call_partial", index: 1, id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
				{ type: "tool_call_partial", index: 2, id: "call_2", name: "list_files", arguments: '{"dir":"."}' },
			])
		})

		it("emits REFUSAL_TEXT_PREFIX only once per refusal", async () => {
			const core = createCore()
			core.startResponse()
			const out: any[] = []
			for (const e of [
				{ type: "response.refusal.delta", delta: "I cannot " },
				{ type: "response.refusal.delta", delta: "do that." },
			]) {
				out.push(...(await collect(core.processEvent(e, mockModelInfo))))
			}
			expect(out).toEqual([
				{ type: "text", text: `${REFUSAL_TEXT_PREFIX}I cannot ` },
				{ type: "text", text: "do that." },
			])
		})

		it("handles response.incomplete and emits mapped finish_reason", async () => {
			const core = createCore()
			core.startResponse()
			const maxOut = await collect(
				core.processEvent(
					{
						type: "response.incomplete",
						response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
					},
					mockModelInfo,
				),
			)
			expect(maxOut).toEqual([{ type: "finish_reason", finishReason: "length" }])

			const filterOut = await collect(
				core.processEvent(
					{
						type: "response.incomplete",
						response: { status: "incomplete", incomplete_details: { reason: "content_filter" } },
					},
					mockModelInfo,
				),
			)
			expect(filterOut).toEqual([{ type: "finish_reason", finishReason: "content_filter" }])
		})
	})

	describe("Bedrock stream", () => {
		it("emits finish_reason from messageStop.stopReason", async () => {
			const chunks = await collect(
				processBedrockStream(
					(async function* () {
						yield { messageStop: { stopReason: "tool_use" } }
					})(),
					{ onInvokedModelId: vi.fn() },
				),
			)
			expect(chunks).toEqual([{ type: "finish_reason", finishReason: "tool_use" }])
		})
	})

	describe("GeminiHandler", () => {
		it("does not route Gemini profiles to Vertex when vertexJsonCredentials is set", () => {
			const handler = new GeminiHandler({
				geminiApiKey: "gem-key",
				vertexJsonCredentials: JSON.stringify({
					type: "service_account",
					client_email: "a@b.c",
					private_key: "key",
				}),
				vertexProjectId: "proj",
				vertexRegion: "us-central1",
			})
			expect((handler as any).isVertex).toBe(false)
			expect((handler as any).client.vertexai).toBeFalsy()
		})

		it("returns 0 (not undefined) for free $0-priced Gemini models", () => {
			const handler = new GeminiHandler({ geminiApiKey: "gem-key" })
			expect(
				handler.calculateCost({
					info: { ...mockModelInfo, inputPrice: 0, outputPrice: 0 },
					inputTokens: 1000,
					outputTokens: 500,
				}),
			).toBe(0)
		})
	})

	describe("constructor immutability", () => {
		it("OpenAiNativeHandler does not mutate caller-owned options", () => {
			const opts = { openAiNativeApiKey: "key" }
			new OpenAiNativeHandler(opts)
			expect(opts).not.toHaveProperty("enableResponsesReasoningSummary")
		})

		it("AwsBedrockHandler does not mutate caller-owned options", () => {
			const opts = {
				awsRegion: "us-east-1",
				awsCustomArn: "arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-sonnet-4-6",
			}
			const snapshot = { ...opts }
			new AwsBedrockHandler(opts as any)
			expect(opts).toEqual(snapshot)
		})
	})

	describe("o3Family reasoning_effort filtering", () => {
		it("omits disable and unsupported reasoning efforts", () => {
			for (const effort of ["disable", "none", "minimal", "xhigh", "max"] as const) {
				const params = buildO3StreamingRequestParams({
					modelId: "o3",
					systemPrompt: "sys",
					messages: [],
					modelInfo: mockModelInfo,
					options: { reasoningEffort: effort },
					tools: undefined,
					metadata: undefined,
					parallelToolCalls: true,
					isGrokXAI: false,
				})
				expect(params.reasoning_effort).toBeUndefined()
			}
		})
	})

	describe("RouterProvider", () => {
		class TestRouter extends RouterProvider {
			createMessage(): any {
				throw new Error("unused")
			}
		}

		it("does not spread openAiHeaders into router client and handles empty modelId", () => {
			const router = new TestRouter({
				name: "openrouter",
				baseURL: "https://example.com/v1",
				apiKey: "key",
				modelId: "",
				defaultModelId: "default-model",
				defaultModelInfo: mockModelInfo,
				options: { openAiHeaders: { "X-Custom-Leak": "nope" } },
			})
			expect(router.getModel().id).toBe("default-model")
			expect((router as any).client._options.defaultHeaders).not.toHaveProperty("X-Custom-Leak")
		})
	})

	describe("fetchers", () => {
		it("getOpenRouterModels and getOpenRouterModelEndpoints pass CONTROL_REQUEST_TIMEOUT_MS and strip trailing slashes", async () => {
			const getSpy = vi.spyOn(axios, "get").mockResolvedValue({ data: { data: [] } })
			await getOpenRouterModels({ openRouterBaseUrl: "https://proxy.example.com/v1///" })
			expect(getSpy).toHaveBeenCalledWith("https://proxy.example.com/v1/models", {
				timeout: CONTROL_REQUEST_TIMEOUT_MS,
			})

			getSpy.mockResolvedValueOnce({
				data: { data: { id: "m", name: "m", endpoints: [] } },
			})
			await getOpenRouterModelEndpoints("m", { openRouterBaseUrl: "https://proxy.example.com/v1///" })
			expect(getSpy).toHaveBeenLastCalledWith("https://proxy.example.com/v1/models/m/endpoints", {
				timeout: CONTROL_REQUEST_TIMEOUT_MS,
			})
		})

		it("getDeepSeekModels strips multiple trailing slashes before /models", async () => {
			const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }))
			vi.stubGlobal("fetch", fetchSpy)
			await getDeepSeekModels("https://api.deepseek.com/v1///", "key")
			expect(fetchSpy.mock.calls[0][0]).toBe("https://api.deepseek.com/models")
		})

		it("getLiteLLMModels preserves $0 pricing", async () => {
			vi.spyOn(axios, "get").mockResolvedValueOnce({
				data: {
					data: [
						{
							model_name: "free-model",
							model_info: {
								input_cost_per_token: 0,
								output_cost_per_token: 0,
								cache_creation_input_token_cost: 0,
								cache_read_input_token_cost: 0,
							},
							litellm_params: { model: "openai/free" },
						},
					],
				},
			})
			const models = await getLiteLLMModels("key", "http://localhost:4000")
			expect(models["free-model"]).toMatchObject({
				inputPrice: 0,
				outputPrice: 0,
				cacheWritesPrice: 0,
				cacheReadsPrice: 0,
			})
		})
	})

	describe("additional provider guards", () => {
		it("MistralHandler omits tools/toolChoice when tools empty or tool_choice is none, uses toolCall.index, emits finish_reason, wraps stream errors, and null-guards usage", async () => {
			const { MistralHandler } = await import("../mistral")
			const handler = new MistralHandler({ mistralApiKey: "key", apiModelId: "mistral-large-latest" })
			const streamSpy = vi.fn().mockResolvedValue({
				async *[Symbol.asyncIterator]() {
					yield {
						data: {
							choices: [
								{
									delta: {
										toolCalls: [{ index: 3, id: "tc3", function: { name: "fn", arguments: "{}" } }],
									},
									finishReason: "tool_calls",
								},
							],
						},
					}
				},
			})
			const completeSpy = vi.fn().mockResolvedValue({ choices: [{ message: { content: "hi" } }] })
			;(handler as any).client = { chat: { stream: streamSpy, complete: completeSpy } }

			const chunks = await collect(
				handler.createMessage("sys", [], { taskId: "t", tools: [], tool_choice: "none" }),
			)
			expect(streamSpy.mock.calls[0][0]).not.toHaveProperty("tools")
			expect(streamSpy.mock.calls[0][0]).not.toHaveProperty("toolChoice")
			expect(chunks).toEqual([
				{ type: "tool_call_partial", index: 3, id: "tc3", name: "fn", arguments: "{}" },
				{ type: "finish_reason", finishReason: "tool_calls" },
			])

			streamSpy.mockResolvedValueOnce(
				throwingStream(Object.assign(new Error("stream boom"), { statusCode: 502 })),
			)
			await expect(collect(handler.createMessage("sys", []))).rejects.toMatchObject({
				message: "Mistral completion error: stream boom",
				status: 502,
			})

			expect(await handler.completePromptWithUsage("p")).toEqual({ text: "hi", usage: undefined })
		})

		it("DeepSeekHandler falls back to default model when apiModelId is empty string", async () => {
			const { DeepSeekHandler } = await import("../deepseek")
			const { deepSeekDefaultModelId } = await import("@tumble-code/types")
			const handler = new DeepSeekHandler({ deepSeekApiKey: "key", apiModelId: "" })
			expect(handler.getModel().id).toBe(deepSeekDefaultModelId)
		})

		it("LiteLLMHandler skips cache_control on image_url blocks and forwards parallel_tool_calls", async () => {
			const { LiteLLMHandler } = await import("../lite-llm")
			const handler = new LiteLLMHandler({
				litellmBaseUrl: "http://localhost:4000",
				litellmApiKey: "key",
				litellmModelId: "m",
				litellmUsePromptCache: true,
			})
			vi.spyOn(handler, "fetchModel").mockResolvedValue({
				id: "m",
				info: { ...mockModelInfo, supportsPromptCache: true, contextWindow: 1000, maxTokens: 900 },
			})
			const createSpy = vi.fn().mockReturnValue({
				withResponse: async () => ({ data: (async function* () {})() }),
			})
			;(handler as any).client = { chat: { completions: { create: createSpy } } }

			await collect(
				handler.createMessage(
					"sys",
					[
						{
							role: "user",
							content: [
								{ type: "text", text: "look" },
								{ type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
							],
						},
					],
					{ taskId: "t", parallelToolCalls: false },
				),
			)
			const req = createSpy.mock.calls[0][0]
			expect(req.parallel_tool_calls).toBe(false)
			// Clamped to 20% of contextWindow (1000 * 0.2 = 200), not raw 900.
			expect(req.max_tokens).toBe(200)
			const userParts = req.messages[1].content
			expect(userParts[1].type).toBe("image_url")
			expect(userParts[1]).not.toHaveProperty("cache_control")
		})

		it("OpenRouterHandler matches ~anthropic/ for beta header and forwards baseUrl/parallel_tool_calls", async () => {
			const { OpenRouterHandler } = await import("../openrouter")
			const handler = new OpenRouterHandler({
				openRouterApiKey: "key",
				openRouterBaseUrl: "https://custom-or.example.com/api/v1",
				openRouterModelId: "~anthropic/claude-sonnet-latest",
			})
			vi.spyOn(handler, "fetchModel").mockResolvedValue({
				id: "~anthropic/claude-sonnet-latest",
				info: mockModelInfo,
				maxTokens: 1024,
				temperature: 0,
				topP: undefined,
				reasoning: undefined,
			} as any)
			const createSpy = vi.fn().mockResolvedValue((async function* () {})())
			;(handler as any).client = { chat: { completions: { create: createSpy } } }

			await collect(handler.createMessage("sys", [], { taskId: "t", parallelToolCalls: false }))
			expect(createSpy.mock.calls[0][0].parallel_tool_calls).toBe(false)
			expect(createSpy.mock.calls[0][1].headers).toEqual({
				"x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14",
			})
		})

		it("MiniMaxHandler strips trailing slashes before checking /v1 and filters non-Anthropic blocks", async () => {
			const { MiniMaxHandler } = await import("../minimax")
			const handler = new MiniMaxHandler({
				minimaxApiKey: "key",
				minimaxBaseUrl: "https://proxy.example.com/v1///" as any,
			})
			expect((handler as any).client.baseURL).toBe("https://proxy.example.com/anthropic")

			const createSpy = vi.fn().mockResolvedValue((async function* () {})())
			;(handler as any).client.messages = { create: createSpy }

			await collect(
				handler.createMessage("sys", [
					{
						role: "assistant",
						content: [{ type: "reasoning", text: "internal" } as any, { type: "text", text: "visible" }],
					},
				]),
			)
			expect(createSpy.mock.calls[0][0].messages).toEqual([
				{ role: "assistant", content: [{ type: "text", text: "visible" }] },
			])
		})

		it("OpenAiCodexHandler filters unsupported reasoningEffort values", async () => {
			const { OpenAiCodexHandler } = await import("../openai-codex")
			const handler = new OpenAiCodexHandler({ reasoningEffort: "minimal" as any })
			const model = {
				id: "gpt-5",
				info: {
					...mockModelInfo,
					supportsReasoningEffort: ["low", "medium", "high"],
					reasoningEffort: "medium",
				},
			}
			expect((handler as any).getReasoningEffort(model)).toBe("medium")
			const noEffortModel = { id: "plain", info: { ...mockModelInfo, supportsReasoningEffort: false } }
			expect((handler as any).getReasoningEffort(noEffortModel)).toBeUndefined()
		})

		it("OpenAiHandler emits finish_reason in non-streaming response and logs errors in getOpenAiModels", async () => {
			const { OpenAiHandler, getOpenAiModels } = await import("../openai")
			const { logger } = await import("../../../utils/logging")
			const handler = new OpenAiHandler({
				openAiApiKey: "key",
				openAiModelId: "gpt-4o",
				openAiStreamingEnabled: false,
			})
			;(handler as any).client = {
				chat: {
					completions: {
						create: vi.fn().mockResolvedValue({
							choices: [{ message: { content: "done" }, finish_reason: "length" }],
							usage: { prompt_tokens: 5, completion_tokens: 3 },
						}),
					},
				},
			}
			const chunks = await collect(handler.createMessage("sys", []))
			expect(chunks).toContainEqual({ type: "finish_reason", finishReason: "length" })

			vi.spyOn(axios, "get").mockRejectedValueOnce(new Error("network down"))
			expect(await getOpenAiModels("https://example.com/v1", "key")).toEqual([])
			expect(logger.error).toHaveBeenCalled()
		})

		it("XAIHandler supports cancelRequest and wraps stream iteration errors", async () => {
			const { XAIHandler } = await import("../xai")
			const handler = new XAIHandler({ xaiApiKey: "key" })
			let capturedSignal: AbortSignal | undefined
			;(handler as any).client = {
				responses: {
					create: vi.fn().mockImplementation(async (_body: unknown, opts: { signal?: AbortSignal }) => {
						capturedSignal = opts?.signal
						return {
							[Symbol.asyncIterator]() {
								return {
									next: () => {
										handler.cancelRequest()
										return Promise.reject(
											Object.assign(new Error("socket closed"), { status: 503 }),
										)
									},
								}
							},
						}
					}),
				},
			}
			await expect(collect(handler.createMessage("sys", []))).rejects.toMatchObject({
				message: "xAI completion error: socket closed",
				status: 503,
			})
			expect(capturedSignal?.aborted).toBe(true)
		})

		it("BaseOpenAiCompatibleProvider omits temperature when supportsTemperature is false and wraps stream errors", async () => {
			const { BaseOpenAiCompatibleProvider } = await import("../base-openai-compatible-provider")
			class TestCompat extends BaseOpenAiCompatibleProvider<string> {
				constructor() {
					super({
						apiKey: "key",
						providerName: "TestCompat",
						baseURL: "https://example.com/v1",
						defaultProviderModelId: "no-temp",
						providerModels: {
							"no-temp": { ...mockModelInfo, supportsTemperature: false },
						},
					})
				}
			}
			const handler = new TestCompat()
			expect((handler as any).getSamplingParams()).not.toHaveProperty("temperature")
			;(handler as any).client = {
				chat: {
					completions: {
						create: vi
							.fn()
							.mockResolvedValue(
								throwingStream(Object.assign(new Error("mid-stream fail"), { status: 500 })),
							),
					},
				},
			}
			await expect(collect(handler.createMessage("sys", []))).rejects.toMatchObject({
				message: "TestCompat completion error: mid-stream fail",
				status: 500,
			})
		})

		it("NativeOllamaHandler validates reasoningEffort against supported levels", async () => {
			const { NativeOllamaHandler } = await import("../native-ollama")
			const handler = new NativeOllamaHandler({
				ollamaBaseUrl: "http://localhost:11434",
				reasoningEffort: "xhigh" as any,
			})
			const info = {
				...mockModelInfo,
				supportsReasoningEffort: ["low", "medium", "high"],
				reasoningEffort: "medium",
			}
			expect((handler as any).think(info)).toBeUndefined()
			const validHandler = new NativeOllamaHandler({
				ollamaBaseUrl: "http://localhost:11434",
				reasoningEffort: "high" as any,
			})
			expect((validHandler as any).think(info)).toBe("high")
			const noDefault = { ...mockModelInfo, supportsReasoningEffort: ["low", "high"] }
			expect((handler as any).think(noDefault)).toBeUndefined()
		})

		it("Bedrock preserves awsBedrockServiceTier multiplier on prompt router invoked model", () => {
			const handler = new AwsBedrockHandler({
				awsRegion: "us-east-1",
				awsBedrockServiceTier: "PRIORITY",
				apiModelId: "anthropic.claude-sonnet-4-6",
			})
			const baseInfo = handler.getModel().info
			;(handler as any).useInvokedModelForCost(
				"arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6",
				"arn:aws:bedrock:us-east-1:123456789012:prompt-router/my-router",
			)
			expect(handler.getModel().info.inputPrice).toBe(baseInfo.inputPrice)
			expect(handler.getModel().id).toBe("arn:aws:bedrock:us-east-1:123456789012:prompt-router/my-router")
		})

		it("MistralHandler enforces timeoutMs even when metadata.signal is provided", async () => {
			vi.useFakeTimers()
			try {
				const { MistralHandler } = await import("../mistral")
				const handler = new MistralHandler({ mistralApiKey: "key", apiModelId: "mistral-large-latest" })
				;(handler as any).timeoutMs = 50
				let capturedSignal: AbortSignal | undefined
				const streamSpy = vi.fn().mockImplementation(
					(_req: unknown, opts?: { fetchOptions?: { signal?: AbortSignal } }) =>
						new Promise((_resolve, reject) => {
							capturedSignal = opts?.fetchOptions?.signal
							capturedSignal?.addEventListener("abort", () => {
								reject(new DOMException("aborted", "AbortError"))
							})
						}),
				)
				;(handler as any).client = { chat: { stream: streamSpy } }

				const taskController = new AbortController()
				const promise = collect(
					handler.createMessage("sys", [], { taskId: "t", signal: taskController.signal }),
				)
				const expectation = expect(promise).rejects.toThrow(/Mistral request timed out after 50ms/)
				await vi.advanceTimersByTimeAsync(60)
				await expectation
				expect(capturedSignal?.aborted).toBe(true)
			} finally {
				vi.useRealTimers()
			}
		})

		it("ResponsesApiCore resets sawRefusal on response.refusal.done in SSE fallback, prefers tracked callId over event.id, and emits tool_calls when streamed without response.output", async () => {
			const core = createCore()
			core.startResponse()

			const sseBody = new ReadableStream<Uint8Array>({
				start(controller) {
					const encoder = new TextEncoder()
					const send = (payload: unknown) =>
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
					send({ type: "response.refusal.delta", delta: "First " })
					send({ type: "response.refusal.delta", delta: "refusal" })
					send({ type: "response.refusal.done" })
					send({ type: "response.refusal.delta", delta: "Second refusal" })
					controller.close()
				},
			})
			const sseChunks = await collect(
				(core as any).readSse(sseBody, "m", mockModelInfo, new AbortController().signal),
			)
			expect(sseChunks).toEqual([
				{ type: "text", text: `${REFUSAL_TEXT_PREFIX}First ` },
				{ type: "text", text: "refusal" },
				{ type: "text", text: `${REFUSAL_TEXT_PREFIX}Second refusal` },
			])

			core.startResponse()
			const toolChunks: any[] = []
			for (const e of [
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file" },
				},
				{
					type: "response.function_call_arguments.delta",
					id: "fc_1",
					item_id: "fc_1",
					output_index: 0,
					delta: '{"path":"a"}',
				},
				{ type: "response.completed", response: {} },
			]) {
				toolChunks.push(...(await collect(core.processEvent(e, mockModelInfo))))
			}
			expect(toolChunks).toEqual([
				{ type: "tool_call_partial", index: 0, id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
				{ type: "finish_reason", finishReason: "tool_calls" },
			])
		})
	})
})
