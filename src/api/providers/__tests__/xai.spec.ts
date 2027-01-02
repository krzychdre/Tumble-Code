// npx vitest api/providers/__tests__/xai.spec.ts

// Mock TelemetryService - must come before other imports
const mockCaptureException = vitest.hoisted(() => vitest.fn())
vitest.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureException: mockCaptureException,
		},
	},
}))

const mockResponsesCreate = vitest.fn()

vitest.mock("openai", () => {
	const mockConstructor = vitest.fn()

	return {
		__esModule: true,
		default: mockConstructor.mockImplementation(function () {
			return {
				responses: { create: mockResponsesCreate },
			}
		}),
	}
})

import type { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import { xaiDefaultModelId, xaiModels } from "@tumble-code/types"

import { XAIHandler } from "../xai"

// Helper to create an async iterable from events
function mockStream(events: any[]) {
	return {
		[Symbol.asyncIterator]: () => {
			let index = 0
			return {
				async next() {
					if (index < events.length) {
						return { done: false, value: events[index++] }
					}
					return { done: true, value: undefined }
				},
			}
		},
	}
}

describe("XAIHandler", () => {
	let handler: XAIHandler

	beforeEach(() => {
		vi.clearAllMocks()
		mockResponsesCreate.mockClear()
		mockCaptureException.mockClear()
		handler = new XAIHandler({})
	})

	it("should use the correct X.AI base URL", () => {
		expect(OpenAI).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://api.x.ai/v1",
			}),
		)
	})

	it("should use the provided API key", () => {
		vi.clearAllMocks()
		const xaiApiKey = "test-api-key"
		new XAIHandler({ xaiApiKey })
		expect(OpenAI).toHaveBeenCalledWith(
			expect.objectContaining({
				apiKey: xaiApiKey,
			}),
		)
	})

	it("should return default model when no model is specified", () => {
		const model = handler.getModel()
		expect(model.id).toBe(xaiDefaultModelId)
		expect(model.info).toEqual(xaiModels[xaiDefaultModelId])
	})

	it("should return specified model when valid model is provided", () => {
		const testModelId = "grok-3"
		const handlerWithModel = new XAIHandler({ apiModelId: testModelId })
		const model = handlerWithModel.getModel()
		expect(model.id).toBe(testModelId)
		expect(model.info).toEqual(xaiModels[testModelId])
	})

	it("should use Responses API (client.responses.create)", async () => {
		mockResponsesCreate.mockResolvedValueOnce(mockStream([]))

		const stream = handler.createMessage("test prompt", [])
		await stream.next()

		expect(mockResponsesCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				model: xaiDefaultModelId,
				instructions: "test prompt",
				stream: true,
				store: false,
				include: ["reasoning.encrypted_content"],
			}),
			{ signal: expect.any(AbortSignal) },
		)
	})

	it("createMessage should yield text content from stream", async () => {
		const testContent = "This is test content"

		mockResponsesCreate.mockResolvedValueOnce(
			mockStream([{ type: "response.output_text.delta", delta: testContent }]),
		)

		const stream = handler.createMessage("system prompt", [])
		const firstChunk = await stream.next()

		expect(firstChunk.done).toBe(false)
		expect(firstChunk.value).toEqual({
			type: "text",
			text: testContent,
		})
	})

	it("createMessage should yield reasoning content from stream", async () => {
		const testReasoning = "Test reasoning content"

		mockResponsesCreate.mockResolvedValueOnce(
			mockStream([{ type: "response.reasoning_text.delta", delta: testReasoning }]),
		)

		const stream = handler.createMessage("system prompt", [])
		const firstChunk = await stream.next()

		expect(firstChunk.done).toBe(false)
		expect(firstChunk.value).toEqual({
			type: "reasoning",
			text: testReasoning,
		})
	})

	it("createMessage should yield usage data from response.completed", async () => {
		mockResponsesCreate.mockResolvedValueOnce(
			mockStream([
				{
					type: "response.completed",
					response: {
						usage: {
							input_tokens: 10,
							output_tokens: 20,
							input_tokens_details: { cached_tokens: 5 },
							output_tokens_details: { reasoning_tokens: 8 },
						},
					},
				},
			]),
		)

		const stream = handler.createMessage("system prompt", [])
		const chunks = []
		for await (const chunk of stream) {
			chunks.push(chunk)
		}

		expect(chunks).toEqual([
			{ type: "finish_reason", finishReason: "stop" },
			expect.objectContaining({
				type: "usage",
				inputTokens: 10,
				outputTokens: 20,
				cacheReadTokens: 5,
				reasoningTokens: 8,
			}),
		])
	})

	it("createMessage should yield tool_call from output_item.done", async () => {
		mockResponsesCreate.mockResolvedValueOnce(
			mockStream([
				{
					type: "response.output_item.done",
					item: {
						type: "function_call",
						call_id: "call_123",
						name: "test_tool",
						arguments: '{"arg1":"value"}',
					},
				},
			]),
		)

		const stream = handler.createMessage("system prompt", [])
		const firstChunk = await stream.next()

		expect(firstChunk.done).toBe(false)
		expect(firstChunk.value).toEqual({
			type: "tool_call",
			id: "call_123",
			name: "test_tool",
			arguments: '{"arg1":"value"}',
		})
	})

	it("yields each reasoning item of the final response with the function call that follows it", async () => {
		const item = (id: string) => ({ type: "reasoning", id, summary: [], encrypted_content: `enc-${id}` })
		const call = (id: string) => ({ type: "function_call", call_id: id, name: "read_file", arguments: "{}" })
		const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }
		mockResponsesCreate.mockResolvedValueOnce(
			mockStream([
				{
					type: "response.completed",
					response: {
						output: [
							item("rs_1"),
							message,
							item("rs_2"),
							item("rs_3"),
							call("c1"),
							call("c2"),
							item("rs_4"),
						],
					},
				},
			]),
		)

		const chunks = []
		for await (const chunk of handler.createMessage("system prompt", [])) {
			chunks.push(chunk)
		}

		expect(chunks.filter((chunk) => chunk.type === "thinking_block")).toEqual([
			{
				type: "thinking_block",
				block: { type: "reasoning_item", item: item("rs_1") },
				beforeToolUseId: undefined,
			},
			{ type: "thinking_block", block: { type: "reasoning_item", item: item("rs_2") }, beforeToolUseId: "c1" },
			{ type: "thinking_block", block: { type: "reasoning_item", item: item("rs_3") }, beforeToolUseId: "c1" },
			{
				type: "thinking_block",
				block: { type: "reasoning_item", item: item("rs_4") },
				beforeToolUseId: undefined,
			},
		])
	})

	it("sends stored reasoning items back unchanged in their place, with the task id as prompt_cache_key", async () => {
		const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc", status: "completed" }
		mockResponsesCreate.mockResolvedValueOnce(mockStream([]))

		const messages = [
			{ role: "user", content: "Read a.ts" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Reading it." },
					{ type: "reasoning_item", item: reasoning },
					{ type: "tool_use", id: "c1", name: "read_file", input: { path: "a.ts" } },
				],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "x" }] },
		] as Anthropic.Messages.MessageParam[]
		await handler.createMessage("system prompt", messages, { taskId: "task-1" }).next()

		expect(mockResponsesCreate.mock.calls[0][0]).toEqual(
			expect.objectContaining({
				prompt_cache_key: "task-1",
				input: [
					{ role: "user", content: [{ type: "input_text", text: "Read a.ts" }] },
					{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading it." }] },
					reasoning,
					{ type: "function_call", call_id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' },
					{ type: "function_call_output", call_id: "c1", output: "x" },
				],
			}),
		)
	})

	const optionalArgTool = {
		type: "function" as const,
		function: {
			name: "test_tool",
			description: "A test tool",
			parameters: {
				type: "object",
				properties: { arg1: { type: "string" }, arg2: { type: "string" } },
				required: ["arg1"],
			},
		},
	}

	it.each([
		["off by default", {}, false, optionalArgTool.function.parameters],
		[
			"on with strictTools",
			{ strictTools: true },
			true,
			{ ...optionalArgTool.function.parameters, required: ["arg1", "arg2"], additionalProperties: false },
		],
	])("sends tools in Responses API format, strict %s", async (_name, options, strict, parameters) => {
		mockResponsesCreate.mockResolvedValueOnce(mockStream([]))

		const stream = new XAIHandler(options).createMessage("test prompt", [], {
			taskId: "test-task-id",
			tools: [optionalArgTool],
		})
		await stream.next()

		expect(mockResponsesCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				tools: [{ type: "function", name: "test_tool", description: "A test tool", parameters, strict }],
				tool_choice: "auto",
				parallel_tool_calls: true,
			}),
			{ signal: expect.any(AbortSignal) },
		)
	})

	// The same reasoning field as createMessage.
	it.each([
		[
			"with the selected effort",
			{ apiModelId: "grok-4.7", reasoningEffort: "xhigh" as const },
			{ effort: "xhigh" },
		],
		[
			"without reasoning for a model without effort",
			{ apiModelId: "grok-3", reasoningEffort: "high" as const },
			undefined,
		],
	])("completePrompt sends the prompt %s and returns the text", async (_label, options, reasoning) => {
		mockResponsesCreate.mockResolvedValueOnce({ output_text: "This is a test response" })

		const result = await new XAIHandler(options).completePrompt("test prompt")

		expect(result).toBe("This is a test response")
		expect(mockResponsesCreate).toHaveBeenCalledWith(
			{
				model: options.apiModelId,
				input: [{ role: "user", content: [{ type: "input_text", text: "test prompt" }] }],
				store: false,
				...(reasoning ? { reasoning } : {}),
			},
			{ signal: expect.any(AbortSignal) },
		)
	})

	it("should handle errors in completePrompt", async () => {
		const errorMessage = "API error"
		mockResponsesCreate.mockRejectedValueOnce(new Error(errorMessage))

		await expect(handler.completePrompt("test prompt")).rejects.toThrow(`xAI completion error: ${errorMessage}`)
	})

	// The Responses API takes reasoning.effort, not the Chat Completions reasoning_effort.
	it.each([
		["the model's default effort", { apiModelId: "grok-4.7" }, "high"],
		["the selected effort", { apiModelId: "grok-4.7", reasoningEffort: "xhigh" as const }, "xhigh"],
		["effort none on grok-4.3", { apiModelId: "grok-4.3", reasoningEffort: "none" as const }, "none"],
	])("sends %s as reasoning.effort", async (_label, options, effort) => {
		mockResponsesCreate.mockResolvedValueOnce(mockStream([]))

		await new XAIHandler(options).createMessage("test prompt", []).next()

		expect(mockResponsesCreate.mock.calls[0][0].reasoning).toEqual({ effort })
	})

	it("should not include reasoning for a model without reasoning effort", async () => {
		const regularHandler = new XAIHandler({
			apiModelId: "grok-3",
			reasoningEffort: "high",
		})

		mockResponsesCreate.mockResolvedValueOnce(mockStream([]))

		const stream = regularHandler.createMessage("test prompt", [])
		await stream.next()

		const callArgs = mockResponsesCreate.mock.calls[mockResponsesCreate.mock.calls.length - 1][0]
		expect(callArgs).not.toHaveProperty("reasoning")
	})

	it("should handle errors in createMessage", async () => {
		const errorMessage = "Stream error"
		mockResponsesCreate.mockRejectedValueOnce(new Error(errorMessage))

		const stream = handler.createMessage("test prompt", [])
		await expect(stream.next()).rejects.toThrow(`xAI completion error: ${errorMessage}`)
	})
})
