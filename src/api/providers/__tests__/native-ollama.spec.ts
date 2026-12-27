// npx vitest run api/providers/__tests__/native-ollama.spec.ts

import { NativeOllamaHandler, resolveOllamaModel } from "../native-ollama"
import { ApiHandlerOptions } from "@tumble-code/core/browser"
import { getOllamaModelInfo, getOllamaModels } from "../fetchers/ollama"
import { getModelsFromCache } from "../fetchers/modelCache"

// Mock the ollama package
const mockChat = vitest.fn()
vitest.mock("ollama", () => {
	return {
		Ollama: vitest.fn().mockImplementation(function () {
			return {
				chat: mockChat,
			}
		}),
		Message: vitest.fn(),
	}
})

// Mock the ollama fetcher functions
vitest.mock("../fetchers/ollama", () => ({
	getOllamaModels: vitest.fn(),
	getOllamaModelInfo: vitest.fn(),
}))

vitest.mock("../fetchers/modelCache", () => ({
	getModelsFromCache: vitest.fn(),
}))

const mockGetOllamaModels = vitest.mocked(getOllamaModels)
const mockGetOllamaModelInfo = vitest.mocked(getOllamaModelInfo)
const mockGetModelsFromCache = vitest.mocked(getModelsFromCache)

describe("NativeOllamaHandler", () => {
	let handler: NativeOllamaHandler

	beforeEach(() => {
		vitest.clearAllMocks()
		mockGetModelsFromCache.mockReturnValue(undefined)

		// Default mocks for ollama fetchers
		mockGetOllamaModels.mockResolvedValue({
			llama2: {
				contextWindow: 4096,
				maxTokens: 4096,
				supportsImages: false,
				supportsPromptCache: false,
			},
		})
		mockGetOllamaModelInfo.mockResolvedValue({
			contextWindow: 4096,
			maxTokens: 4096,
			supportsImages: false,
			supportsPromptCache: false,
		})

		const options: ApiHandlerOptions = {
			apiModelId: "llama2",
			ollamaModelId: "llama2",
			ollamaBaseUrl: "http://localhost:11434",
		}

		handler = new NativeOllamaHandler(options)
	})

	describe("createMessage", () => {
		it("should stream messages from Ollama", async () => {
			// Mock the chat response as an async generator
			mockChat.mockImplementation(async function* () {
				yield {
					message: { content: "Hello" },
					eval_count: undefined,
					prompt_eval_count: undefined,
				}
				yield {
					message: { content: " world" },
					eval_count: 2,
					prompt_eval_count: 10,
				}
			})

			const systemPrompt = "You are a helpful assistant"
			const messages = [{ role: "user" as const, content: "Hi there" }]

			const stream = handler.createMessage(systemPrompt, messages)
			const results = []

			for await (const chunk of stream) {
				results.push(chunk)
			}

			expect(results).toHaveLength(3)
			expect(results[0]).toEqual({ type: "text", text: "Hello" })
			expect(results[1]).toEqual({ type: "text", text: " world" })
			expect(results[2]).toEqual({ type: "usage", inputTokens: 10, outputTokens: 2 })
		})

		it("should not include num_ctx by default", async () => {
			// Mock the chat response
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "Response" } }
			})

			const stream = handler.createMessage("System", [{ role: "user" as const, content: "Test" }])

			// Consume the stream
			for await (const _ of stream) {
				// consume stream
			}

			// Verify that num_ctx was NOT included in the options
			expect(mockChat).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.not.objectContaining({
						num_ctx: expect.anything(),
					}),
				}),
			)
		})

		it("should include num_ctx when explicitly set via ollamaNumCtx", async () => {
			const options: ApiHandlerOptions = {
				apiModelId: "llama2",
				ollamaModelId: "llama2",
				ollamaBaseUrl: "http://localhost:11434",
				ollamaNumCtx: 8192, // Explicitly set num_ctx
			}

			handler = new NativeOllamaHandler(options)

			// Mock the chat response
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "Response" } }
			})

			const stream = handler.createMessage("System", [{ role: "user" as const, content: "Test" }])

			// Consume the stream
			for await (const _ of stream) {
				// consume stream
			}

			// Verify that num_ctx was included with the specified value
			expect(mockChat).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.objectContaining({
						num_ctx: 8192,
					}),
				}),
			)
		})

		it("should handle DeepSeek R1 models with reasoning detection", async () => {
			const options: ApiHandlerOptions = {
				apiModelId: "deepseek-r1",
				ollamaModelId: "deepseek-r1",
				ollamaBaseUrl: "http://localhost:11434",
			}

			handler = new NativeOllamaHandler(options)

			// Mock response with thinking tags
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "<think>Let me think" } }
				yield { message: { content: " about this</think>" } }
				yield { message: { content: "The answer is 42" } }
			})

			const stream = handler.createMessage("System", [{ role: "user" as const, content: "Question?" }])
			const results = []

			for await (const chunk of stream) {
				results.push(chunk)
			}

			// Should detect reasoning vs regular text
			expect(results.some((r) => r.type === "reasoning")).toBe(true)
			expect(results.some((r) => r.type === "text")).toBe(true)
		})
	})

	describe("completePrompt", () => {
		it("should complete a prompt without streaming", async () => {
			mockChat.mockResolvedValue({
				message: { content: "This is the response" },
			})

			const result = await handler.completePrompt("Tell me a joke")

			expect(mockChat).toHaveBeenCalledWith({
				model: "llama2",
				messages: [{ role: "user", content: "Tell me a joke" }],
				stream: false,
				options: {
					temperature: 0,
				},
			})
			expect(result).toBe("This is the response")
		})

		it("should not include num_ctx in completePrompt by default", async () => {
			mockChat.mockResolvedValue({
				message: { content: "Response" },
			})

			await handler.completePrompt("Test prompt")

			// Verify that num_ctx was NOT included in the options
			expect(mockChat).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.not.objectContaining({
						num_ctx: expect.anything(),
					}),
				}),
			)
		})

		it("should include num_ctx in completePrompt when explicitly set", async () => {
			const options: ApiHandlerOptions = {
				apiModelId: "llama2",
				ollamaModelId: "llama2",
				ollamaBaseUrl: "http://localhost:11434",
				ollamaNumCtx: 4096, // Explicitly set num_ctx
			}

			handler = new NativeOllamaHandler(options)

			mockChat.mockResolvedValue({
				message: { content: "Response" },
			})

			await handler.completePrompt("Test prompt")

			// Verify that num_ctx was included with the specified value
			expect(mockChat).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.objectContaining({
						num_ctx: 4096,
					}),
				}),
			)
		})
	})

	describe("error handling", () => {
		it("should handle connection refused errors", async () => {
			const error = new Error("ECONNREFUSED") as any
			error.code = "ECONNREFUSED"
			mockChat.mockRejectedValue(error)

			const stream = handler.createMessage("System", [{ role: "user" as const, content: "Test" }])

			await expect(async () => {
				for await (const _ of stream) {
					// consume stream
				}
			}).rejects.toThrow("Ollama service is not running")
		})

		it("should handle model not found errors", async () => {
			const error = new Error("Not found") as any
			error.status = 404
			mockChat.mockRejectedValue(error)

			const stream = handler.createMessage("System", [{ role: "user" as const, content: "Test" }])

			await expect(async () => {
				for await (const _ of stream) {
					// consume stream
				}
			}).rejects.toThrow("Model llama2 not found in Ollama")
		})

		// The real ollama client throws its ResponseError with the HTTP status in
		// `status_code` (not `status`). Drive the real client against a fake fetch
		// that answers 404 the way the Ollama server does for a model that is not
		// pulled, so the spec breaks if the package ever changes that shape.
		it("shows the pull hint for the real ollama ResponseError (status_code 404)", async () => {
			const { Ollama: RealOllama } = await vitest.importActual<typeof import("ollama")>("ollama")
			let requests = 0
			const realClient = new RealOllama({
				host: "http://localhost:11434",
				fetch: (async () => {
					requests++
					return new Response(JSON.stringify({ error: 'model "llama2" not found, try pulling it first' }), {
						status: 404,
						headers: { "Content-Type": "application/json" },
					})
				}) as typeof fetch,
			})
			mockChat.mockImplementation((request: any) => realClient.chat(request))

			const stream = handler.createMessage("System", [{ role: "user" as const, content: "Test" }])

			let caught: any
			try {
				for await (const _ of stream) {
					// consume stream
				}
			} catch (error) {
				caught = error
			}

			expect(requests).toBe(1)
			expect(caught).toBeInstanceOf(Error)
			expect(caught.message).toBe(
				"Model llama2 not found in Ollama. Please pull the model first with: ollama pull llama2",
			)
			// The retry loop and the chat error row read `.status`.
			expect(caught.status).toBe(404)
		})
	})

	describe("getModel", () => {
		it("should return the configured model", () => {
			const model = handler.getModel()
			expect(model.id).toBe("llama2")
			expect(model.info).toBeDefined()
		})

		it("reads warm getModelsFromCache('ollama') before fetchModel() runs", () => {
			mockGetModelsFromCache.mockReturnValue({
				llama2: {
					contextWindow: 32768,
					maxTokens: 4096,
					supportsImages: true,
					supportsPromptCache: false,
				},
			})

			const model = handler.getModel()

			expect(mockGetModelsFromCache).toHaveBeenCalledWith("ollama")
			expect(mockGetOllamaModelInfo).not.toHaveBeenCalled()
			expect(mockGetOllamaModels).not.toHaveBeenCalled()
			expect(model).toEqual({
				id: "llama2",
				info: {
					contextWindow: 32768,
					maxTokens: 4096,
					supportsImages: true,
					supportsPromptCache: false,
				},
			})
		})

		it("prefers fetched model metadata over warm cache entries", async () => {
			mockGetModelsFromCache.mockReturnValue({
				llama2: {
					contextWindow: 16384,
					maxTokens: 2048,
					supportsImages: false,
					supportsPromptCache: false,
				},
			})
			mockGetOllamaModelInfo.mockResolvedValue({
				contextWindow: 65536,
				maxTokens: 8192,
				supportsImages: true,
				supportsPromptCache: false,
			})

			await handler.fetchModel()
			const model = handler.getModel()

			expect(model.info.contextWindow).toBe(65536)
			expect(model.info.maxTokens).toBe(8192)
		})

		it("overrides contextWindow and caps maxTokens when ollamaNumCtx is lower than maxTokens", () => {
			const models = {
				llama2: {
					contextWindow: 128000,
					maxTokens: 16384,
					supportsImages: false,
					supportsPromptCache: false,
				},
			}

			const model = resolveOllamaModel({ ollamaModelId: "llama2", ollamaNumCtx: 8192 }, models)

			expect(model.info.contextWindow).toBe(8192)
			expect(model.info.maxTokens).toBe(8192)
			// Original cached metadata must not be mutated
			expect(models.llama2.contextWindow).toBe(128000)
			expect(models.llama2.maxTokens).toBe(16384)
		})

		it("preserves fetched contextWindow when ollamaNumCtx is unset", () => {
			const models = {
				llama2: {
					contextWindow: 65536,
					maxTokens: 8192,
					supportsImages: false,
					supportsPromptCache: false,
				},
			}

			expect(resolveOllamaModel({ ollamaModelId: "llama2" }, models).info).toEqual(models.llama2)
		})

		it("does not overwrite maxTokens -1 or smaller values when ollamaNumCtx is set", () => {
			const models = {
				unlimited: {
					contextWindow: 128000,
					maxTokens: -1,
					supportsImages: false,
					supportsPromptCache: false,
				},
				smaller: {
					contextWindow: 4096,
					maxTokens: 2048,
					supportsImages: false,
					supportsPromptCache: false,
				},
			}

			expect(resolveOllamaModel({ ollamaModelId: "unlimited", ollamaNumCtx: 8192 }, models).info).toMatchObject({
				contextWindow: 8192,
				maxTokens: -1,
			})
			expect(resolveOllamaModel({ ollamaModelId: "smaller", ollamaNumCtx: 8192 }, models).info).toMatchObject({
				contextWindow: 8192,
				maxTokens: 2048,
			})
		})
	})

	describe("tool calling", () => {
		it("should include tools when tools are provided", async () => {
			// Model metadata should not gate tool inclusion; metadata.tools controls it.
			mockGetOllamaModels.mockResolvedValue({
				"llama3.2": {
					contextWindow: 128000,
					maxTokens: 4096,
					supportsImages: true,
					supportsPromptCache: false,
				},
			})

			const options: ApiHandlerOptions = {
				apiModelId: "llama3.2",
				ollamaModelId: "llama3.2",
				ollamaBaseUrl: "http://localhost:11434",
			}

			handler = new NativeOllamaHandler(options)

			// Mock the chat response
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "I will use the tool" } }
			})

			const tools = [
				{
					type: "function" as const,
					function: {
						name: "get_weather",
						description: "Get the weather for a location",
						parameters: {
							type: "object",
							properties: {
								location: { type: "string", description: "The city name" },
							},
							required: ["location"],
						},
					},
				},
			]

			const stream = handler.createMessage(
				"System",
				[{ role: "user" as const, content: "What's the weather?" }],
				{ taskId: "test", tools },
			)

			// Consume the stream
			for await (const _ of stream) {
				// consume stream
			}

			// Verify tools were passed to the API
			expect(mockChat).toHaveBeenCalledWith(
				expect.objectContaining({
					tools: [
						{
							type: "function",
							function: {
								name: "get_weather",
								description: "Get the weather for a location",
								parameters: {
									type: "object",
									properties: {
										location: { type: "string", description: "The city name" },
									},
									required: ["location"],
								},
							},
						},
					],
				}),
			)
		})

		it("should include tools even when model metadata doesn't advertise tool support", async () => {
			// Model metadata should not gate tool inclusion; metadata.tools controls it.
			mockGetOllamaModels.mockResolvedValue({
				llama2: {
					contextWindow: 4096,
					maxTokens: 4096,
					supportsImages: false,
					supportsPromptCache: false,
				},
			})

			// Mock the chat response
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "Response without tools" } }
			})

			const tools = [
				{
					type: "function" as const,
					function: {
						name: "get_weather",
						description: "Get the weather",
						parameters: { type: "object", properties: {} },
					},
				},
			]

			const stream = handler.createMessage("System", [{ role: "user" as const, content: "Test" }], {
				taskId: "test",
				tools,
			})

			// Consume the stream
			for await (const _ of stream) {
				// consume stream
			}

			// Verify tools were passed
			expect(mockChat).toHaveBeenCalledWith(
				expect.objectContaining({
					tools: expect.any(Array),
				}),
			)
		})

		it("should not include tools when no tools are provided", async () => {
			// Model metadata should not gate tool inclusion; metadata.tools controls it.
			mockGetOllamaModels.mockResolvedValue({
				"llama3.2": {
					contextWindow: 128000,
					maxTokens: 4096,
					supportsImages: true,
					supportsPromptCache: false,
				},
			})

			const options: ApiHandlerOptions = {
				apiModelId: "llama3.2",
				ollamaModelId: "llama3.2",
				ollamaBaseUrl: "http://localhost:11434",
			}

			handler = new NativeOllamaHandler(options)

			// Mock the chat response
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "Response" } }
			})

			const stream = handler.createMessage("System", [{ role: "user" as const, content: "Test" }], {
				taskId: "test",
			})

			// Consume the stream
			for await (const _ of stream) {
				// consume stream
			}

			// Verify tools were NOT passed
			expect(mockChat).toHaveBeenCalledWith(
				expect.not.objectContaining({
					tools: expect.anything(),
				}),
			)
		})

		it("should yield tool_call_partial when model returns tool calls", async () => {
			// Model metadata should not gate tool inclusion; metadata.tools controls it.
			mockGetOllamaModels.mockResolvedValue({
				"llama3.2": {
					contextWindow: 128000,
					maxTokens: 4096,
					supportsImages: true,
					supportsPromptCache: false,
				},
			})

			const options: ApiHandlerOptions = {
				apiModelId: "llama3.2",
				ollamaModelId: "llama3.2",
				ollamaBaseUrl: "http://localhost:11434",
			}

			handler = new NativeOllamaHandler(options)

			// Mock the chat response with tool calls
			mockChat.mockImplementation(async function* () {
				yield {
					message: {
						content: "",
						tool_calls: [
							{
								function: {
									name: "get_weather",
									arguments: { location: "San Francisco" },
								},
							},
						],
					},
				}
			})

			const tools = [
				{
					type: "function" as const,
					function: {
						name: "get_weather",
						description: "Get the weather for a location",
						parameters: {
							type: "object",
							properties: {
								location: { type: "string" },
							},
							required: ["location"],
						},
					},
				},
			]

			const stream = handler.createMessage(
				"System",
				[{ role: "user" as const, content: "What's the weather in SF?" }],
				{ taskId: "test", tools },
			)

			const results = []
			for await (const chunk of stream) {
				results.push(chunk)
			}

			// Should yield a tool_call_partial chunk with a unique turn-scoped ID
			const toolCallChunk = results.find((r) => r.type === "tool_call_partial")
			expect(toolCallChunk).toBeDefined()
			expect(toolCallChunk).toEqual({
				type: "tool_call_partial",
				index: 0,
				id: expect.stringMatching(/^ollama-tool-[0-9a-f]{8}-0$/),
				name: "get_weather",
				arguments: JSON.stringify({ location: "San Francisco" }),
			})
		})

		it("should yield tool_call_end events after tool_call_partial chunks", async () => {
			// Model metadata should not gate tool inclusion; metadata.tools controls it.
			mockGetOllamaModels.mockResolvedValue({
				"llama3.2": {
					contextWindow: 128000,
					maxTokens: 4096,
					supportsImages: true,
					supportsPromptCache: false,
				},
			})

			const options: ApiHandlerOptions = {
				apiModelId: "llama3.2",
				ollamaModelId: "llama3.2",
				ollamaBaseUrl: "http://localhost:11434",
			}

			handler = new NativeOllamaHandler(options)

			// Mock the chat response with multiple tool calls
			mockChat.mockImplementation(async function* () {
				yield {
					message: {
						content: "",
						tool_calls: [
							{
								function: {
									name: "get_weather",
									arguments: { location: "San Francisco" },
								},
							},
							{
								function: {
									name: "get_time",
									arguments: { timezone: "PST" },
								},
							},
						],
					},
				}
			})

			const tools = [
				{
					type: "function" as const,
					function: {
						name: "get_weather",
						description: "Get the weather for a location",
						parameters: {
							type: "object",
							properties: { location: { type: "string" } },
							required: ["location"],
						},
					},
				},
				{
					type: "function" as const,
					function: {
						name: "get_time",
						description: "Get the current time in a timezone",
						parameters: {
							type: "object",
							properties: { timezone: { type: "string" } },
							required: ["timezone"],
						},
					},
				},
			]

			const stream = handler.createMessage(
				"System",
				[{ role: "user" as const, content: "What's the weather and time in SF?" }],
				{ taskId: "test", tools },
			)

			const results = []
			for await (const chunk of stream) {
				results.push(chunk)
			}

			// Should yield tool_call_partial chunks
			const toolCallPartials = results.filter((r) => r.type === "tool_call_partial")
			expect(toolCallPartials).toHaveLength(2)

			// Should yield tool_call_end events for each tool call with matching unique IDs
			const toolCallEnds = results.filter((r) => r.type === "tool_call_end")
			expect(toolCallEnds).toHaveLength(2)
			expect(toolCallEnds[0]).toEqual({
				type: "tool_call_end",
				id: expect.stringMatching(/^ollama-tool-[0-9a-f]{8}-0$/),
			})
			expect(toolCallEnds[1]).toEqual({
				type: "tool_call_end",
				id: expect.stringMatching(/^ollama-tool-[0-9a-f]{8}-1$/),
			})
			expect(toolCallEnds[0].id).toBe((toolCallPartials[0] as any).id)
			expect(toolCallEnds[1].id).toBe((toolCallPartials[1] as any).id)

			// tool_call_end should come after tool_call_partial
			// Find the last tool_call_partial index
			let lastPartialIndex = -1
			for (let i = results.length - 1; i >= 0; i--) {
				if (results[i].type === "tool_call_partial") {
					lastPartialIndex = i
					break
				}
			}
			const firstEndIndex = results.findIndex((r) => r.type === "tool_call_end")
			expect(firstEndIndex).toBeGreaterThan(lastPartialIndex)
		})

		it("fetches only the active model via getOllamaModelInfo and caches it", async () => {
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "hi" } }
			})

			for await (const _ of handler.createMessage("System", [{ role: "user", content: "1" }])) {
				// consume
			}
			for await (const _ of handler.createMessage("System", [{ role: "user", content: "2" }])) {
				// consume
			}

			expect(mockGetOllamaModelInfo).toHaveBeenCalledTimes(1)
			expect(mockGetOllamaModelInfo).toHaveBeenCalledWith("http://localhost:11434", undefined, "llama2")
			expect(mockGetOllamaModels).not.toHaveBeenCalled()
		})

		it("scopes toolResultImages per tool result message", async () => {
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			const messages = [
				{
					role: "user" as const,
					content: [
						{
							type: "tool_result" as const,
							tool_use_id: "t1",
							content: [
								{
									type: "image" as const,
									source: { type: "base64" as const, media_type: "image/png" as const, data: "IMG1" },
								},
							],
						},
						{
							type: "tool_result" as const,
							tool_use_id: "t2",
							content: "second result",
						},
					],
				},
			]

			for await (const _ of handler.createMessage("System", messages)) {
				// consume
			}

			const sent = mockChat.mock.calls[0][0].messages
			expect(sent[1].images).toEqual(["IMG1"])
			expect(sent[2].images).toBeUndefined()
		})

		it("caps num_predict under compactProfile", async () => {
			const compactHandler = new NativeOllamaHandler({
				apiModelId: "llama2",
				ollamaModelId: "llama2",
				ollamaBaseUrl: "http://localhost:11434",
				compactProfile: true,
			})
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			for await (const _ of compactHandler.createMessage("System", [{ role: "user", content: "hi" }])) {
				// consume
			}

			expect(mockChat).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.objectContaining({
						num_predict: expect.any(Number),
					}),
				}),
			)
			expect(mockChat.mock.calls[0][0].options.num_predict).toBeGreaterThan(0)
		})

		it("passes wireCaptureFetch to the Ollama client", async () => {
			const { Ollama } = await import("ollama")
			const { wireCaptureFetch } = await import("../utils/wire-capture")
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			for await (const _ of handler.createMessage("System", [{ role: "user", content: "hi" }])) {
				// consume
			}

			expect(Ollama).toHaveBeenCalledWith(expect.objectContaining({ fetch: wireCaptureFetch }))
		})
	})
})
