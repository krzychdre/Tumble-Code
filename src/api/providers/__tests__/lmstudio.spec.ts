// Mock OpenAI client - must come before other imports
const mockCreate = vi.hoisted(() => vi.fn())
vi.mock("openai", async () => {
	const { openAiModuleMock, defaultOpenAiCreate } = await import("./provider-test-helpers")
	return openAiModuleMock(mockCreate.mockImplementation(defaultOpenAiCreate))
})

import type { Anthropic } from "@anthropic-ai/sdk"

import { LmStudioHandler } from "../lm-studio"
import type { ApiHandlerOptions } from "@tumble-code/core/browser"

describe("LmStudioHandler", () => {
	let handler: LmStudioHandler
	let mockOptions: ApiHandlerOptions

	beforeEach(() => {
		mockOptions = {
			apiModelId: "local-model",
			lmStudioModelId: "local-model",
			lmStudioBaseUrl: "http://localhost:1234",
		}
		handler = new LmStudioHandler(mockOptions)
		mockCreate.mockClear()
	})

	describe("constructor", () => {
		it("should initialize with provided options", () => {
			expect(handler).toBeInstanceOf(LmStudioHandler)
			expect(handler.getModel().id).toBe(mockOptions.lmStudioModelId)
		})

		it("should use default base URL if not provided", () => {
			const handlerWithoutUrl = new LmStudioHandler({
				apiModelId: "local-model",
				lmStudioModelId: "local-model",
			})
			expect(handlerWithoutUrl).toBeInstanceOf(LmStudioHandler)
		})
	})

	describe("createMessage", () => {
		const systemPrompt = "You are a helpful assistant."
		const messages: Anthropic.Messages.MessageParam[] = [
			{
				role: "user",
				content: "Hello!",
			},
		]

		it("should handle streaming responses", async () => {
			const stream = handler.createMessage(systemPrompt, messages)
			const chunks: any[] = []
			for await (const chunk of stream) {
				chunks.push(chunk)
			}

			expect(chunks.length).toBeGreaterThan(0)
			const textChunks = chunks.filter((chunk) => chunk.type === "text")
			expect(textChunks).toHaveLength(1)
			expect(textChunks[0].text).toBe("Test response")
		})

		it("should handle API errors", async () => {
			mockCreate.mockRejectedValueOnce(new Error("API Error"))

			const stream = handler.createMessage(systemPrompt, messages)

			await expect(async () => {
				for await (const _chunk of stream) {
					// Should not reach here
				}
			}).rejects.toThrow("Please check the LM Studio developer logs to debug what went wrong")
		})
	})

	describe("input token estimate (DEF-C16)", () => {
		it("counts tool_result content and tool_use arguments, not only text parts", async () => {
			mockCreate.mockImplementationOnce(async () => ({
				[Symbol.asyncIterator]: async function* () {
					yield { choices: [{ delta: { content: "ok" }, index: 0 }] }
				},
			}))
			const fileBody = "export const a = 1\n".repeat(50)
			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: "Read a.ts" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.ts" } }],
				},
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: fileBody }] },
			]
			// The input estimate goes through the per-handler count cache.
			const countTokensSpy = vi
				.spyOn(handler as unknown as { countInputTokens: LmStudioHandler["countTokens"] }, "countInputTokens")
				.mockResolvedValue(7)

			for await (const _chunk of handler.createMessage("system", messages)) {
				// drain
			}

			const inputBlocks = countTokensSpy.mock.calls[0][0]
			expect(inputBlocks[0]).toEqual({ type: "text", text: "system" })
			expect(inputBlocks).toContainEqual(
				expect.objectContaining({ type: "tool_result", tool_use_id: "call_1", content: fileBody }),
			)
			expect(inputBlocks).toContainEqual(
				expect.objectContaining({ type: "tool_use", name: "read_file", input: { path: "a.ts" } }),
			)
		})

		it("counts content, reasoning, and tool call names/arguments in fallback output token estimation", async () => {
			mockCreate.mockImplementationOnce(async () => ({
				[Symbol.asyncIterator]: async function* () {
					yield { choices: [{ delta: { reasoning_content: "think " }, index: 0 }] }
					yield { choices: [{ delta: { reasoning: "more " }, index: 0 }] }
					yield {
						choices: [
							{
								delta: {
									content: "answer ",
									tool_calls: [
										{ index: 0, function: { name: "read_file", arguments: '{"path":"a"}' } },
									],
								},
								index: 0,
							},
						],
					}
					// If both reasoning_content and reasoning appear in one delta, prefer reasoning_content only.
					yield {
						choices: [
							{
								delta: {
									reasoning_content: "primary ",
									reasoning: "duplicate ",
								},
								index: 0,
							},
						],
					}
				},
			}))

			vi.spyOn(
				handler as unknown as { countInputTokens: LmStudioHandler["countTokens"] },
				"countInputTokens",
			).mockResolvedValue(5)
			const countTokensSpy = vi.spyOn(handler, "countTokens").mockResolvedValue(12)

			const chunks: any[] = []
			for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
				chunks.push(chunk)
			}

			expect(countTokensSpy).toHaveBeenCalledWith([
				{ type: "text", text: 'think more answer read_file{"path":"a"}primary ' },
			])
			expect(chunks.filter((c) => c.type === "usage")).toEqual([
				{ type: "usage", inputTokens: 5, outputTokens: 12 },
			])
		})
	})

	describe("client timeout", () => {
		it("uses inherited BaseProvider timeoutMs when creating the OpenAI client", async () => {
			const OpenAI = (await import("openai")).default as unknown as ReturnType<typeof vi.fn>
			OpenAI.mockClear()

			const instance = new LmStudioHandler(mockOptions)
			const expectedTimeout = (instance as unknown as { timeoutMs: number }).timeoutMs

			expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ timeout: expectedTimeout }))
		})
	})

	describe("completePrompt", () => {
		it("should complete prompt successfully", async () => {
			const result = await handler.completePrompt("Test prompt")
			expect(result).toBe("Test response")
			expect(mockCreate).toHaveBeenCalledWith(
				{
					model: mockOptions.lmStudioModelId,
					messages: [{ role: "user", content: "Test prompt" }],
					temperature: 0,
					stream: false,
				},
				expect.objectContaining({
					signal: expect.any(AbortSignal),
				}),
			)
		})

		it("should handle API errors", async () => {
			mockCreate.mockRejectedValueOnce(new Error("API Error"))
			await expect(handler.completePrompt("Test prompt")).rejects.toThrow(
				"Please check the LM Studio developer logs to debug what went wrong",
			)
		})

		it("should handle empty response", async () => {
			mockCreate.mockResolvedValueOnce({
				choices: [{ message: { content: "" } }],
			})
			const result = await handler.completePrompt("Test prompt")
			expect(result).toBe("")
		})
	})

	describe("streaming with choices-less SSE chunks", () => {
		const systemPrompt = "You are a helpful assistant."
		const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hello!" }]

		it("should not crash when first chunk has choices: undefined (keepalive)", async () => {
			mockCreate.mockImplementationOnce(async (options) => {
				if (!options.stream) return {}
				return {
					[Symbol.asyncIterator]: async function* () {
						// keepalive / usage-only chunk with no choices
						yield { choices: undefined, usage: null }
						// normal delta with content
						yield {
							choices: [{ delta: { content: "Hello back" }, index: 0 }],
							usage: null,
						}
						// final usage-only chunk with empty choices
						yield {
							choices: [],
							usage: { prompt_tokens: 1, completion_tokens: 2 },
						}
					},
				}
			})

			const stream = handler.createMessage(systemPrompt, messages)
			const chunks: any[] = []
			for await (const chunk of stream) {
				chunks.push(chunk)
			}

			const textChunks = chunks.filter((c) => c.type === "text")
			expect(textChunks).toHaveLength(1)
			expect(textChunks[0].text).toBe("Hello back")
		})

		it("should return empty string when completePrompt response has choices: []", async () => {
			mockCreate.mockResolvedValueOnce({ choices: [], usage: {} })
			const result = await handler.completePrompt("Test prompt")
			expect(result).toBe("")
		})
	})

	describe("getModel", () => {
		it("should return model info", () => {
			const modelInfo = handler.getModel()
			expect(modelInfo.id).toBe(mockOptions.lmStudioModelId)
			expect(modelInfo.info).toBeDefined()
			expect(modelInfo.info.maxTokens).toBe(-1)
			expect(modelInfo.info.contextWindow).toBe(128_000)
		})
	})

	describe("abort / cancelRequest", () => {
		it("should pass an AbortSignal as the second argument to chat.completions.create in createMessage", async () => {
			const stream = handler.createMessage("system prompt", [])
			await stream.next()

			expect(mockCreate).toHaveBeenCalledTimes(1)
			const secondArg = mockCreate.mock.calls[0][1]
			expect(secondArg).toBeDefined()
			expect(secondArg.signal).toBeInstanceOf(AbortSignal)
		})

		it("should pass an AbortSignal as the second argument to chat.completions.create in completePrompt", async () => {
			await handler.completePrompt("test prompt")

			expect(mockCreate).toHaveBeenCalledTimes(1)
			const secondArg = mockCreate.mock.calls[0][1]
			expect(secondArg).toBeDefined()
			expect(secondArg.signal).toBeInstanceOf(AbortSignal)
		})

		it("should abort the signal when cancelRequest() is called", async () => {
			// Mock a stream that yields one chunk then blocks
			mockCreate.mockImplementationOnce(async () => ({
				[Symbol.asyncIterator]: () => ({
					next: vi
						.fn()
						.mockResolvedValueOnce({
							done: false,
							value: { choices: [{ delta: { content: "chunk1" } }] },
						})
						.mockImplementationOnce(() => new Promise(() => {})), // never resolves
				}),
			}))

			const stream = handler.createMessage("system prompt", [])
			const iterator = stream[Symbol.asyncIterator]()

			// Get first chunk
			const first = await iterator.next()
			expect(first.done).toBe(false)

			// Now cancel
			handler.cancelRequest()

			// All active abort controllers should be cleared
			expect((handler as any).activeControllers.size).toBe(0)
		})

		it("should create a fresh AbortController per request", async () => {
			const stream1 = handler.createMessage("system prompt", [])
			await stream1.next()
			const signal1 = mockCreate.mock.calls[0][1].signal as AbortSignal

			const stream2 = handler.createMessage("system prompt", [])
			await stream2.next()
			const signal2 = mockCreate.mock.calls[1][1].signal as AbortSignal

			expect(signal1).not.toBe(signal2)
		})

		it("should not destroy the client when cancelRequest(false)", async () => {
			handler.cancelRequest(false)
			expect((handler as any).client).toBeDefined()
		})

		it("should destroy the client when cancelRequest(true)", async () => {
			handler.cancelRequest(true)
			expect((handler as any).client).toBeNull()
		})
	})

	describe("local-model parity", () => {
		it("preserves the server error message alongside the LM Studio hint", async () => {
			mockCreate.mockRejectedValueOnce(new Error("Context size exceeded"))

			const stream = handler.createMessage("system", [{ role: "user", content: "hi" }])

			await expect(async () => {
				for await (const _chunk of stream) {
					// drain
				}
			}).rejects.toThrow(/Context size exceeded[\s\S]*Please check the LM Studio developer logs/)
		})

		it("uses server-reported usage and skips local token counting when present", async () => {
			const countInputSpy = vi.spyOn(
				handler as unknown as { countInputTokens: LmStudioHandler["countTokens"] },
				"countInputTokens",
			)
			mockCreate.mockImplementationOnce(async () => ({
				[Symbol.asyncIterator]: async function* () {
					yield { choices: [{ delta: { content: "hi" }, index: 0 }] }
					yield { choices: [], usage: { prompt_tokens: 42, completion_tokens: 7 } }
				},
			}))

			const chunks: any[] = []
			for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
				chunks.push(chunk)
			}

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({ stream_options: { include_usage: true } }),
				expect.anything(),
			)
			expect(countInputSpy).not.toHaveBeenCalled()
			expect(chunks.filter((c) => c.type === "usage")).toEqual([
				expect.objectContaining({ type: "usage", inputTokens: 42, outputTokens: 7 }),
			])
		})

		it("applies compact profile output cap and disables parallel tool calls", async () => {
			const compactHandler = new LmStudioHandler({
				...mockOptions,
				compactProfile: true,
			})

			for await (const _chunk of compactHandler.createMessage("system", [{ role: "user", content: "hi" }])) {
				// drain
			}

			const sent = mockCreate.mock.calls[0][0]
			expect(sent.parallel_tool_calls).toBe(false)
			expect(sent.max_completion_tokens).toBeGreaterThan(0)
		})

		it("preserves reasoning fields when openAiPreserveReasoning is enabled", async () => {
			const reasoningHandler = new LmStudioHandler({
				...mockOptions,
				openAiPreserveReasoning: true,
			})
			expect(reasoningHandler.getModel().info.preserveReasoning).toBe(true)

			const messages = [
				{ role: "user" as const, content: "Solve" },
				{
					role: "assistant" as const,
					content: [
						{ type: "reasoning" as const, text: "thinking" } as any,
						{ type: "text" as const, text: "done" },
					],
				},
			]

			for await (const _chunk of reasoningHandler.createMessage("system", messages)) {
				// drain
			}

			const sentMessages = mockCreate.mock.calls[0][0].messages
			expect(sentMessages[2]).toEqual(
				expect.objectContaining({
					role: "assistant",
					reasoning_content: "thinking",
					reasoning: "thinking",
				}),
			)
		})
	})
})
