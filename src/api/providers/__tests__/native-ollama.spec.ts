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

// Mock the ollama fetcher functions while preserving pure helpers (getErrorCode, normalizeOllamaBaseUrl)
vitest.mock("../fetchers/ollama", async (importOriginal) => ({
	...(await importOriginal<typeof import("../fetchers/ollama")>()),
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

			expect(mockGetModelsFromCache).toHaveBeenCalledWith("ollama", "http://localhost:11434")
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

		it("sets preserveReasoning when openAiPreserveReasoning is enabled", () => {
			const models = {
				llama2: {
					contextWindow: 65536,
					maxTokens: 8192,
					supportsImages: false,
					supportsPromptCache: false,
				},
			}

			expect(resolveOllamaModel({ ollamaModelId: "llama2", openAiPreserveReasoning: true }, models).info).toEqual(
				{
					...models.llama2,
					preserveReasoning: true,
				},
			)
			expect(
				resolveOllamaModel(
					{ ollamaModelId: "llama2", ollamaNumCtx: 4096, openAiPreserveReasoning: true },
					models,
				).info,
			).toEqual({
				...models.llama2,
				contextWindow: 4096,
				maxTokens: 4096,
				preserveReasoning: true,
			})
			expect(
				resolveOllamaModel({ ollamaModelId: "llama2", openAiPreserveReasoning: false }, models).info
					.preserveReasoning,
			).toBeUndefined()
			// Original cached metadata must not be mutated
			expect(models.llama2).not.toHaveProperty("preserveReasoning")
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

		it("does not yield tool_call_end and yields finish_reason from chunk.done_reason", async () => {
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

			// Mock the chat response with multiple tool calls and a final done chunk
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
				yield {
					message: { content: "" },
					done: true,
					done_reason: "stop",
					prompt_eval_count: 15,
					eval_count: 7,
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

			const toolCallPartials = results.filter((r) => r.type === "tool_call_partial")
			expect(toolCallPartials).toHaveLength(2)

			// tool_call_end is dead (TaskStreamProcessor finalizes on finish_reason)
			expect(results.filter((r) => r.type === "tool_call_end")).toHaveLength(0)

			expect(results.slice(-2)).toEqual([
				{ type: "finish_reason", finishReason: "stop" },
				{ type: "usage", inputTokens: 15, outputTokens: 7 },
			])
		})

		it("does not emit finish_reason when done_reason is absent", async () => {
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "hi" }, done: true }
			})

			const results = []
			for await (const chunk of handler.createMessage("System", [{ role: "user", content: "1" }])) {
				results.push(chunk)
			}

			expect(results).toEqual([{ type: "text", text: "hi" }])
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

		it("sends tool results as role: 'tool' with tool_name and omits tool_name when unknown", async () => {
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			const messages = [
				{
					role: "assistant" as const,
					content: [
						{ type: "text" as const, text: "Calling tool" },
						{ type: "tool_use" as const, id: "t1", name: "read_file", input: { path: "a.ts" } },
					],
				},
				{
					role: "user" as const,
					content: [
						{ type: "tool_result" as const, tool_use_id: "t1", content: "file content" },
						{ type: "tool_result" as const, tool_use_id: "unknown-id", content: "orphan result" },
					],
				},
			]

			for await (const _ of handler.createMessage("System", messages)) {
				// consume
			}

			const sent = mockChat.mock.calls[0][0].messages
			expect(sent[2]).toEqual({ role: "tool", tool_name: "read_file", content: "file content" })
			expect(sent[3]).toEqual({ role: "tool", content: "orphan result" })
			expect(sent[3]).not.toHaveProperty("tool_name")
		})

		it("moves tool_result images into a trailing user message when there are no non-tool blocks", async () => {
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			const messages = [
				{
					role: "assistant" as const,
					content: [{ type: "tool_use" as const, id: "t1", name: "read_image", input: {} }],
				},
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
			expect(sent[2]).toEqual({
				role: "tool",
				tool_name: "read_image",
				content: "(see following user message for image)",
			})
			expect(sent[2].images).toBeUndefined()
			expect(sent[3]).toEqual({ role: "tool", content: "second result" })
			expect(sent[3].images).toBeUndefined()
			expect(sent[4]).toEqual({
				role: "user",
				content: "(see attached image from tool result)",
				images: ["IMG1"],
			})
		})

		it("merges tool_result images into the following user message when non-tool blocks are present", async () => {
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			const messages = [
				{
					role: "assistant" as const,
					content: [{ type: "tool_use" as const, id: "t1", name: "capture", input: {} }],
				},
				{
					role: "user" as const,
					content: [
						{
							type: "tool_result" as const,
							tool_use_id: "t1",
							content: [
								{ type: "text" as const, text: "captured" },
								{
									type: "image" as const,
									source: {
										type: "base64" as const,
										media_type: "image/png" as const,
										data: "TOOL_IMG",
									},
								},
							],
						},
						{ type: "text" as const, text: "What do you see?" },
						{
							type: "image" as const,
							source: { type: "base64" as const, media_type: "image/png" as const, data: "USER_IMG" },
						},
					],
				},
			]

			for await (const _ of handler.createMessage("System", messages)) {
				// consume
			}

			const sent = mockChat.mock.calls[0][0].messages
			expect(sent[2]).toEqual({
				role: "tool",
				tool_name: "capture",
				content: "captured\n(see following user message for image)",
			})
			expect(sent[2].images).toBeUndefined()
			expect(sent[3]).toEqual({
				role: "user",
				content: "What do you see?",
				images: ["TOOL_IMG", "USER_IMG"],
			})
		})

		it("round-trips assistant reasoning as Message.thinking only when openAiPreserveReasoning is enabled", async () => {
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			const messages = [
				{ role: "user" as const, content: "Solve it" },
				{
					role: "assistant" as const,
					content: [
						{ type: "reasoning", text: "first thought" },
						{ type: "thinking", thinking: "second thought" },
						{ type: "text", text: "done" },
					] as unknown as Array<{ type: "text"; text: string }>,
				},
			]

			const preservingHandler = new NativeOllamaHandler({
				apiModelId: "llama2",
				ollamaModelId: "llama2",
				ollamaBaseUrl: "http://localhost:11434",
				openAiPreserveReasoning: true,
			})
			for await (const _ of preservingHandler.createMessage("System", messages)) {
				// consume
			}
			expect(mockChat.mock.calls[0][0].messages[2]).toEqual({
				role: "assistant",
				content: "done",
				thinking: "first thought\nsecond thought",
			})

			mockChat.mockClear()
			for await (const _ of handler.createMessage("System", messages)) {
				// consume
			}
			expect(mockChat.mock.calls[0][0].messages[2]).toEqual({
				role: "assistant",
				content: "done",
			})
			expect(mockChat.mock.calls[0][0].messages[2]).not.toHaveProperty("thinking")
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

		it("wraps wireCaptureFetch for the Ollama client", async () => {
			const { Ollama } = await import("ollama")
			const { runWithWireCapture } = await import("../utils/wire-capture")
			const captured: unknown[] = []
			const fakeFetch = vitest.fn(async () => new Response("{}"))
			vitest.stubGlobal("fetch", fakeFetch)
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			try {
				for await (const _ of handler.createMessage("System", [{ role: "user", content: "hi" }])) {
					// consume
				}

				const clientOptions = vitest.mocked(Ollama).mock.calls.at(-1)?.[0]
				expect(typeof clientOptions?.fetch).toBe("function")

				await runWithWireCapture(
					(req) => captured.push(req),
					() => clientOptions!.fetch!("http://localhost:11434/api/chat", { method: "POST", body: '{"a":1}' }),
				)

				expect(captured).toEqual([{ url: "http://localhost:11434/api/chat", method: "POST", body: '{"a":1}' }])
				expect(fakeFetch).toHaveBeenCalledWith(
					"http://localhost:11434/api/chat",
					expect.objectContaining({ signal: expect.any(AbortSignal) }),
				)
			} finally {
				vitest.unstubAllGlobals()
			}
		})

		it("normalizes trailing slashes in ollamaBaseUrl", async () => {
			const { Ollama } = await import("ollama")
			const trailingSlashHandler = new NativeOllamaHandler({
				apiModelId: "llama2",
				ollamaModelId: "llama2",
				ollamaBaseUrl: "http://localhost:11434///",
			})
			mockChat.mockImplementation(async function* () {
				yield { message: { content: "ok" } }
			})

			for await (const _ of trailingSlashHandler.createMessage("System", [{ role: "user", content: "hi" }])) {
				// consume
			}

			expect(Ollama).toHaveBeenCalledWith(expect.objectContaining({ host: "http://localhost:11434" }))
		})

		it("normalizes trailing slashes in ECONNREFUSED error messages", async () => {
			const trailingSlashHandler = new NativeOllamaHandler({
				apiModelId: "llama2",
				ollamaModelId: "llama2",
				ollamaBaseUrl: "http://localhost:11434/",
			})
			const error = new Error("ECONNREFUSED") as any
			error.code = "ECONNREFUSED"
			mockChat.mockRejectedValue(error)

			await expect(async () => {
				for await (const _ of trailingSlashHandler.createMessage("System", [{ role: "user", content: "hi" }])) {
					// consume
				}
			}).rejects.toThrow("Ollama service is not running at http://localhost:11434. Please start Ollama first.")
		})

		it("enforces timeoutMs via the wrapped fetch and clears the timer on response", async () => {
			const { Ollama } = await import("ollama")
			vitest.useFakeTimers()
			try {
				Reflect.set(handler, "timeoutMs", 500)
				mockChat.mockImplementation(async function* () {
					yield { message: { content: "ok" } }
				})
				for await (const _ of handler.createMessage("System", [{ role: "user", content: "hi" }])) {
					// consume
				}

				const wrappedFetch = vitest.mocked(Ollama).mock.calls.at(-1)?.[0]?.fetch
				expect(typeof wrappedFetch).toBe("function")

				// Case 1: hanging fetch times out with TimeoutError
				let seenSignal: AbortSignal | undefined
				vitest.stubGlobal(
					"fetch",
					vitest.fn((_input: unknown, init?: RequestInit) => {
						seenSignal = init?.signal ?? undefined
						return new Promise<Response>((_resolve, reject) => {
							init?.signal?.addEventListener("abort", () => {
								reject(new DOMException("aborted", "AbortError"))
							})
						})
					}),
				)
				const pending = wrappedFetch!("http://localhost:11434/api/chat", { method: "POST" })
				const assertion = expect(pending).rejects.toMatchObject({
					name: "TimeoutError",
					message: "Ollama request timed out after 500ms",
				})
				await vitest.advanceTimersByTimeAsync(500)
				await assertion
				expect(seenSignal?.aborted).toBe(true)

				// Case 2: once fetch resolves, advancing past timeoutMs does not abort the stream signal
				let resolvedSignal: AbortSignal | undefined
				vitest.stubGlobal(
					"fetch",
					vitest.fn(async (_input: unknown, init?: RequestInit) => {
						resolvedSignal = init?.signal ?? undefined
						return new Response("ok")
					}),
				)
				await wrappedFetch!("http://localhost:11434/api/chat", { method: "POST" })
				await vitest.advanceTimersByTimeAsync(1000)
				expect(resolvedSignal?.aborted).toBe(false)
			} finally {
				vitest.unstubAllGlobals()
				vitest.useRealTimers()
			}
		})

		it("aborts an in-flight completePromptWithUsage when cancelRequest() is called", async () => {
			const { Ollama } = await import("ollama")
			let capturedSignal: AbortSignal | undefined
			mockChat.mockImplementation(async () => {
				const clientOptions = vitest.mocked(Ollama).mock.calls.at(-1)?.[0]
				return clientOptions!.fetch!("http://localhost:11434/api/chat", { method: "POST" }).then(() => ({
					message: { content: "never" },
				}))
			})

			vitest.stubGlobal(
				"fetch",
				vitest.fn((_input: unknown, init?: RequestInit) => {
					capturedSignal = init?.signal ?? undefined
					return new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							reject(new DOMException("Request was aborted.", "AbortError"))
						})
					})
				}),
			)

			try {
				const pending = handler.completePromptWithUsage("Summarize")
				await vitest.waitFor(() => expect(capturedSignal).toBeDefined())
				expect(capturedSignal?.aborted).toBe(false)

				handler.cancelRequest()

				await expect(pending).rejects.toThrow("aborted")
				expect(capturedSignal?.aborted).toBe(true)
			} finally {
				vitest.unstubAllGlobals()
			}
		})

		it("does not start chat if cancelRequest() fires while fetchModel() is pending", async () => {
			let resolveModelInfo!: (value: any) => void
			mockGetOllamaModelInfo.mockImplementationOnce(() => new Promise((resolve) => (resolveModelInfo = resolve)))

			const pending = handler.completePromptWithUsage("Summarize")
			await vitest.waitFor(() => expect(resolveModelInfo).toBeTypeOf("function"))

			handler.cancelRequest()
			resolveModelInfo({
				contextWindow: 4096,
				maxTokens: 4096,
				supportsImages: false,
				supportsPromptCache: false,
			})

			await expect(pending).rejects.toThrow("Request was aborted.")
			expect(mockChat).not.toHaveBeenCalled()
		})
	})
})
