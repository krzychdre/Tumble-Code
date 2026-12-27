// cd src && ./node_modules/.bin/vitest run api/providers/__tests__/openai.spec.ts
// Stream reading (text, reasoning fields, think tags, tool call partials, usage once at the
// end) is pinned for both request paths by chat-completions-characterization and the
// streamChatCompletion spec; usage field names by openai-cache-usage-shapes; the compact
// profile by openai.compact.spec. This spec covers what OpenAiHandler adds: the client
// config, the request body of each path, the GLM thinking switch, completePrompt,
// cancellation and the model list.

const mocks = vi.hoisted(() => ({ create: vi.fn() }))

vi.mock("openai", () => {
	const client = () => ({ chat: { completions: { create: mocks.create } } })
	return {
		__esModule: true,
		default: vi.fn(function () {
			return client()
		}),
	}
})
vi.mock("axios", () => ({ default: { get: vi.fn() } }))
vi.mock("../utils/timeout-config", async (importOriginal) => ({
	...(await importOriginal<typeof import("../utils/timeout-config")>()),
	getApiRequestTimeout: vi.fn(() => 600_000),
}))

import OpenAI from "openai"
import axios from "axios"
import { Anthropic } from "@anthropic-ai/sdk"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"
import { DEEP_SEEK_DEFAULT_TEMPERATURE, openAiModelInfoSaneDefaults } from "@tumble-code/types"

import { OpenAiHandler, getOpenAiModels } from "../openai"
import { DEFAULT_HEADERS } from "../constants"
import { wireCaptureFetch } from "../utils/wire-capture"
import { defaultOpenAiCreate } from "./provider-test-helpers"

const baseOptions: ApiHandlerOptions = {
	openAiApiKey: "test-api-key",
	openAiModelId: "gpt-4",
	openAiBaseUrl: "https://api.openai.com/v1",
}

function handlerFor(options: Partial<ApiHandlerOptions> = {}) {
	return new OpenAiHandler({ ...baseOptions, ...options })
}

async function drain(stream: AsyncIterable<any>) {
	const chunks: any[] = []
	for await (const chunk of stream) {
		chunks.push(chunk)
	}
	return chunks
}

/** Body and request options of one createMessage call. */
async function requestOf(
	options: Partial<ApiHandlerOptions> = {},
	messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hello" }],
	metadata?: Parameters<OpenAiHandler["createMessage"]>[2],
) {
	await drain(handlerFor(options).createMessage("System", messages, metadata))
	const [body, requestOptions] = mocks.create.mock.calls.at(-1)!
	return { body, requestOptions }
}

/** Request bodies of every path: createMessage streamed and not, and completePrompt. */
async function bodiesOf(options: Partial<ApiHandlerOptions>) {
	const bodies = []
	for (const openAiStreamingEnabled of [true, false]) {
		bodies.push((await requestOf({ ...options, openAiStreamingEnabled })).body)
	}
	await handlerFor(options).completePrompt("p")
	bodies.push(mocks.create.mock.calls.at(-1)![0])
	return bodies
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.create.mockImplementation(defaultOpenAiCreate)
})

describe("client", () => {
	// An Azure v1 endpoint takes the plain client too: AzureOpenAI would rewrite its path
	// to /deployments/<model>/..., a route v1 does not have.
	it.each([
		["the default endpoint", "", "https://api.openai.com/v1"],
		["an Azure v1 endpoint", "https://res.openai.azure.com/openai/v1", "https://res.openai.azure.com/openai/v1"],
	])("is created lazily, once, with the user's headers for %s", async (_label, openAiBaseUrl, baseURL) => {
		const handler = handlerFor({ openAiBaseUrl, openAiApiKey: "", openAiHeaders: { "X-Team": "a" } })
		expect(OpenAI).not.toHaveBeenCalled()

		await handler.completePrompt("p")
		await handler.completePrompt("p")

		expect(OpenAI).toHaveBeenCalledTimes(1)
		expect(vi.mocked(OpenAI).mock.calls[0][0]).toEqual({
			baseURL,
			apiKey: "not-provided",
			defaultHeaders: { ...DEFAULT_HEADERS, "X-Team": "a" },
			timeout: 600_000,
			fetch: wireCaptureFetch,
		})
	})
})

describe("getModel", () => {
	it("uses the sane defaults and an empty id without settings", () => {
		const { id, info } = new OpenAiHandler({}).getModel()
		expect(id).toBe("")
		expect(info).toEqual(openAiModelInfoSaneDefaults)
	})

	it("reports preserveReasoning in the custom info only when reasoning is returned", () => {
		const custom = { openAiCustomModelInfo: { contextWindow: 1000, supportsPromptCache: false } }
		expect(handlerFor(custom).getModel().info).toEqual(custom.openAiCustomModelInfo)
		expect(handlerFor({ ...custom, openAiPreserveReasoning: true }).getModel().info).toEqual({
			...custom.openAiCustomModelInfo,
			preserveReasoning: true,
		})
	})
})

describe("createMessage request", () => {
	it("streams with usage, the tools and the task signal", async () => {
		const signal = new AbortController().signal
		const tools = [
			{
				type: "function" as const,
				function: { name: "read_file", parameters: { type: "object", properties: {} } },
			},
		]
		const { body, requestOptions } = await requestOf({}, undefined, {
			taskId: "t",
			signal,
			tools,
			tool_choice: "auto",
		})

		expect(body).toMatchObject({
			model: "gpt-4",
			messages: [
				{ role: "system", content: "System" },
				{ role: "user", content: "Hello" },
			],
			stream: true,
			stream_options: { include_usage: true },
			tool_choice: "auto",
			parallel_tool_calls: true,
		})
		expect(body.tools.map((tool: any) => tool.function.name)).toEqual(["read_file"])
		expect(requestOptions.signal.aborted).toBe(false)
	})

	it("turns parallel tool calls off when the task asks", async () => {
		const { body } = await requestOf({}, undefined, { taskId: "t", parallelToolCalls: false })
		expect(body.parallel_tool_calls).toBe(false)
	})

	it.each([
		["omitted by default", {}, undefined],
		["the user's value", { modelTemperature: 0.7 }, 0.7],
		["a user's 0", { modelTemperature: 0 }, 0],
		[
			"the DeepSeek default for deepseek-reasoner",
			{ openAiModelId: "deepseek-reasoner" },
			DEEP_SEEK_DEFAULT_TEMPERATURE,
		],
		[
			"omitted for a model without temperature",
			{
				modelTemperature: 0.7,
				openAiCustomModelInfo: { contextWindow: 1000, supportsPromptCache: false, supportsTemperature: false },
			},
			undefined,
		],
	])("temperature is %s", async (_label, options, temperature) => {
		for (const openAiStreamingEnabled of [true, false]) {
			const { body } = await requestOf({ ...options, openAiStreamingEnabled } as Partial<ApiHandlerOptions>)
			expect(body.temperature).toBe(temperature)
		}
	})

	it.each([
		["the user's max tokens", { includeMaxTokens: true, modelMaxTokens: 32000 }, 32000],
		[
			"the model's max tokens",
			{
				includeMaxTokens: true,
				openAiCustomModelInfo: { contextWindow: 1000, maxTokens: 4096, supportsPromptCache: false },
			},
			4096,
		],
		["nothing with includeMaxTokens off", { includeMaxTokens: false, modelMaxTokens: 32000 }, undefined],
	])("max_completion_tokens is %s", async (_label, options, expected) => {
		const { body } = await requestOf(options as Partial<ApiHandlerOptions>)
		expect(body.max_completion_tokens).toBe(expected)
		expect(body).not.toHaveProperty("max_tokens")
	})

	it.each([
		[true, "medium"],
		[false, undefined],
	])("reasoning effort enabled %s sends reasoning_effort %s", async (enableReasoningEffort, effort) => {
		const bodies = await bodiesOf({
			enableReasoningEffort,
			reasoningEffort: "medium",
			openAiCustomModelInfo: {
				contextWindow: 1000,
				supportsPromptCache: false,
				supportsReasoningEffort: true,
			},
		})
		expect(bodies.map((body) => body.reasoning_effort)).toEqual([effort, effort, effort])
	})

	// x.ai and its subdomains reject stream_options; a substring test once also caught box.ai.
	it.each([
		["https://api.x.ai/v1", false],
		["https://custom.x.ai/v1", false],
		["https://api.x.ai:8443/v1", false],
		["https://box.ai/v1", true],
		["https://api.notx.ai/v1", true],
	])("stream_options for %s: %s", async (openAiBaseUrl, sent) => {
		for (const openAiModelId of ["gpt-4", "o3-mini"]) {
			const { body } = await requestOf({ openAiBaseUrl, openAiModelId })
			expect("stream_options" in body).toBe(sent)
		}
	})

	it.each([true, false])(
		"marks the system prompt and the last text of the last two user messages for caching (streaming: %s)",
		async (openAiStreamingEnabled) => {
			const image = {
				type: "image" as const,
				source: { type: "base64" as const, media_type: "image/png" as const, data: "AA==" },
			}
			const { body } = await requestOf(
				{
					openAiStreamingEnabled,
					openAiCustomModelInfo: { contextWindow: 1000, supportsPromptCache: true },
				},
				[
					{ role: "user", content: "first" },
					{ role: "assistant", content: "answer" },
					{ role: "user", content: [{ type: "text", text: "second" }, image] },
					{ role: "assistant", content: "answer" },
					{ role: "user", content: [image] },
				],
			)
			const ephemeral = { type: "ephemeral" }
			expect(body.messages[0].content).toEqual([{ type: "text", text: "System", cache_control: ephemeral }])
			expect(body.messages[1].content).toBe("first")
			expect(body.messages[3].content[0]).toEqual({ type: "text", text: "second", cache_control: ephemeral })
			// A message without text gets a placeholder text part to carry the breakpoint.
			expect(body.messages[5].content.at(-1)).toEqual({ type: "text", text: "...", cache_control: ephemeral })
		},
	)

	describe("returning reasoning to the model", () => {
		// The history as the task sends it with reasoning kept: the stored reasoning block first in
		// the assistant message, environment details after the tool result.
		const history = [
			{ role: "user", content: "Pick a number and remember it." },
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "I pick 483729.", summary: [] },
					{ type: "text", text: "Picked." },
					{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.ts" } },
				],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "call_1", content: "file body" },
					{ type: "text", text: "<environment_details>ctx</environment_details>" },
				],
			},
		] as unknown as Anthropic.Messages.MessageParam[]

		it("sends no reasoning when the setting is off", async () => {
			const { body } = await requestOf({}, history)
			const assistant = body.messages.find((message: { role: string }) => message.role === "assistant")
			expect(assistant).not.toHaveProperty("reasoning_content")
			expect(assistant).not.toHaveProperty("reasoning")
		})

		it.each([true, false])("sends it under both field names (streaming: %s)", async (openAiStreamingEnabled) => {
			const { body } = await requestOf({ openAiPreserveReasoning: true, openAiStreamingEnabled }, history)
			expect(body.messages).toEqual([
				{ role: "system", content: "System" },
				{ role: "user", content: "Pick a number and remember it." },
				{
					role: "assistant",
					content: "Picked.",
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "read_file", arguments: '{"path":"a.ts"}' },
						},
					],
					reasoning_content: "I pick 483729.",
					reasoning: "I pick 483729.",
				},
				// Text after a tool result goes into the tool message: a user message there would make
				// the server drop the reasoning of the turn.
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "file body\n\n<environment_details>ctx</environment_details>",
				},
			])
		})

		it("leaves deepseek-reasoner's format alone: the system prompt is the first user message", async () => {
			const { body } = await requestOf(
				{ openAiModelId: "deepseek-reasoner", openAiPreserveReasoning: true },
				history,
			)
			expect(body.messages[0]).toEqual({ role: "user", content: "System\nPick a number and remember it." })
			expect(body.messages.some((message: { role: string }) => message.role === "system")).toBe(false)
		})

		it("does not cache deepseek-reasoner's messages", async () => {
			const { body } = await requestOf({
				openAiModelId: "deepseek-reasoner",
				openAiCustomModelInfo: { contextWindow: 1000, supportsPromptCache: true },
			})
			expect(JSON.stringify(body.messages)).not.toContain("cache_control")
		})
	})

	it("sends a non-streaming request and yields its tool calls, text and usage", async () => {
		mocks.create.mockResolvedValueOnce({
			choices: [
				{
					message: {
						content: null,
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "read_file", arguments: '{"path":"a"}' },
							},
							{ id: "call_2", type: "custom", custom: { name: "x", input: "" } },
						],
					},
				},
			],
			usage: { prompt_tokens: 3, completion_tokens: 4 },
		})
		const handler = handlerFor({ openAiStreamingEnabled: false, includeMaxTokens: true, modelMaxTokens: 100 })
		const chunks = await drain(handler.createMessage("System", [{ role: "user", content: "Hi" }]))

		const body = mocks.create.mock.calls[0][0]
		expect(body).not.toHaveProperty("stream")
		expect(body.max_completion_tokens).toBe(100)
		expect(chunks).toEqual([
			{ type: "tool_call", id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
			{ type: "text", text: "" },
			expect.objectContaining({ type: "usage", inputTokens: 3, outputTokens: 4 }),
		])
	})

	it.each([
		["reasoning_content", { reasoning_content: "DeepSeek thoughts", content: "Answer" }, "DeepSeek thoughts"],
		["reasoning", { reasoning: "OpenRouter thoughts", content: "Answer" }, "OpenRouter thoughts"],
		[
			"reasoning_content over empty reasoning_content fallback",
			{ reasoning_content: null, reasoning: "Fallback thoughts", content: "Answer" },
			"Fallback thoughts",
		],
	])("extracts non-streaming %s into a reasoning chunk", async (_label, message, expectedReasoning) => {
		mocks.create.mockResolvedValueOnce({
			choices: [{ message }],
			usage: { prompt_tokens: 2, completion_tokens: 3 },
		})
		const chunks = await drain(
			handlerFor({ openAiStreamingEnabled: false }).createMessage("System", [{ role: "user", content: "Hi" }]),
		)
		expect(chunks).toEqual([
			{ type: "reasoning", text: expectedReasoning },
			{ type: "text", text: "Answer" },
			expect.objectContaining({ type: "usage", inputTokens: 2, outputTokens: 3 }),
		])
	})

	it.each([
		[
			"think tag with trailing text",
			"<think>step by step</think>\nFinal answer",
			[
				{ type: "reasoning", text: "step by step" },
				{ type: "text", text: "\nFinal answer" },
			],
		],
		[
			"thought tag with trailing text",
			"<thought>pondering</thought>Done",
			[
				{ type: "reasoning", text: "pondering" },
				{ type: "text", text: "Done" },
			],
		],
		["think tag only", "<think>only reasoning</think>", [{ type: "reasoning", text: "only reasoning" }]],
	])("splits non-streaming inline %s into reasoning and text chunks", async (_label, content, expectedChunks) => {
		mocks.create.mockResolvedValueOnce({
			choices: [{ message: { content } }],
			usage: { prompt_tokens: 4, completion_tokens: 5 },
		})
		const chunks = await drain(
			handlerFor({ openAiStreamingEnabled: false }).createMessage("System", [{ role: "user", content: "Hi" }]),
		)
		expect(chunks).toEqual([
			...expectedChunks,
			expect.objectContaining({ type: "usage", inputTokens: 4, outputTokens: 5 }),
		])
	})

	it("does not cache deepseek-reasoner's messages in non-streaming mode", async () => {
		const { body } = await requestOf({
			openAiModelId: "deepseek-reasoner",
			openAiStreamingEnabled: false,
			openAiCustomModelInfo: { contextWindow: 1000, supportsPromptCache: true },
		})
		expect(JSON.stringify(body.messages)).not.toContain("cache_control")
	})

	it.each([
		["streaming", {}],
		["non-streaming", { openAiStreamingEnabled: false }],
	])("rethrows a failed %s request once prefixed, keeping the status", async (_label, options) => {
		mocks.create.mockRejectedValueOnce(Object.assign(new Error("Rate limit exceeded"), { status: 429 }))
		await expect(drain(handlerFor(options).createMessage("s", []))).rejects.toMatchObject({
			message: "OpenAI completion error: Rate limit exceeded",
			status: 429,
		})
	})
})

describe("o-series request", () => {
	it.each([
		["streaming", {}, { stream: true, stream_options: { include_usage: true } }],
		["non-streaming", { openAiStreamingEnabled: false }, {}],
	])("sends a %s request with the developer prompt and the model's effort", async (_label, options, streamFields) => {
		const { body } = await requestOf({
			openAiModelId: "o3-mini",
			includeMaxTokens: true,
			modelMaxTokens: 32000,
			modelTemperature: 0.5,
			openAiCustomModelInfo: { contextWindow: 1000, supportsPromptCache: false, reasoningEffort: "high" },
			...options,
		})
		expect(body).toEqual({
			model: "o3-mini",
			messages: [
				{ role: "developer", content: "Formatting re-enabled\nSystem" },
				{ role: "user", content: "Hello" },
			],
			reasoning_effort: "high",
			temperature: undefined,
			tools: undefined,
			tool_choice: undefined,
			parallel_tool_calls: true,
			max_completion_tokens: 32000,
			...streamFields,
		})
	})
})

describe("GLM thinking", () => {
	const glmInfo = {
		contextWindow: 128_000,
		maxTokens: 4096,
		supportsPromptCache: false,
		supportsReasoningEffort: true,
	}

	it.each([
		["reasoning on", "glm-4.7", { enableReasoningEffort: true, reasoningEffort: "low" }, { type: "enabled" }],
		[
			"reasoning on and returned",
			"glm-4.7",
			{ enableReasoningEffort: true, reasoningEffort: "none", openAiPreserveReasoning: true },
			{ type: "enabled", clear_thinking: false },
		],
		[
			"reasoning off, even when returned",
			"glm-4.7",
			{ enableReasoningEffort: false, openAiPreserveReasoning: true },
			{ type: "disabled" },
		],
		// Models Z.ai lists without a "disable" effort reject thinking: disabled, so it stays enabled.
		["GLM-5.3 with reasoning off", "GLM-5.3-NVFP4", { enableReasoningEffort: false }, { type: "enabled" }],
		[
			"GLM-5.3 with reasoning off and returned",
			"GLM-5.3-Flash",
			{ enableReasoningEffort: false, openAiPreserveReasoning: true },
			{ type: "enabled", clear_thinking: false },
		],
		// Local servers serve the Z.ai models under org prefixes and quantization suffixes.
		["GLM-5.4 with reasoning off", "zai-org/GLM-5.4-FP8", { enableReasoningEffort: false }, { type: "enabled" }],
		["GLM-5.3-FlashX with reasoning off", "glm-5.3-flashx", { enableReasoningEffort: false }, { type: "enabled" }],
		["GLM-5.2 with reasoning off", "GLM-5.2-NVFP4", { enableReasoningEffort: false }, { type: "disabled" }],
		["a non-GLM model", "gpt-4-turbo", { enableReasoningEffort: true }, undefined],
	])("%s (%s)", async (_label, openAiModelId, options, thinking) => {
		const bodies = await bodiesOf({
			openAiModelId,
			openAiCustomModelInfo: glmInfo,
			...options,
		} as Partial<ApiHandlerOptions>)
		expect(bodies.map((body) => body.thinking)).toEqual([thinking, thinking, thinking])
	})

	it.each(["glm-4.5-air", "GLM-4.5-Flash", "glm-4.6", "GLM-4.6-Pro", "GLM-5-Pro"])(
		"recognizes %s",
		async (openAiModelId) => {
			const { body } = await requestOf({
				openAiModelId,
				openAiCustomModelInfo: glmInfo,
				enableReasoningEffort: true,
				reasoningEffort: "high",
			})
			expect(body.thinking).toEqual({ type: "enabled" })
		},
	)

	it("passes a max effort through literally", async () => {
		const { body } = await requestOf({
			openAiModelId: "glm-5.3",
			enableReasoningEffort: true,
			reasoningEffort: "max",
			openAiCustomModelInfo: { ...glmInfo, supportsReasoningEffort: ["low", "high", "max"] },
		})
		expect(body.reasoning_effort).toBe("max")
	})
})

describe("completePrompt", () => {
	it("sends the prompt as one user message and returns the text with usage", async () => {
		const result = await handlerFor({ includeMaxTokens: true, modelMaxTokens: 50 }).completePromptWithUsage(
			"Test prompt",
		)
		expect(result).toMatchObject({ text: "Test response", usage: { inputTokens: 10, outputTokens: 5 } })
		expect(mocks.create.mock.calls[0][0]).toEqual({
			model: "gpt-4",
			messages: [{ role: "user", content: "Test prompt" }],
			max_completion_tokens: 50,
		})
	})

	it("returns empty text when the answer has none", async () => {
		mocks.create.mockResolvedValueOnce({ choices: [{ message: { content: "" } }] })
		expect(await handlerFor().completePrompt("p")).toBe("")
	})

	// The error was wrapped twice once ("OpenAI completion error: OpenAI completion error: ...")
	// and the outer wrap dropped the HTTP status.
	it("wraps a failure once and keeps the status", async () => {
		mocks.create.mockRejectedValueOnce(Object.assign(new Error("API Error"), { status: 500 }))
		await expect(handlerFor().completePrompt("p")).rejects.toMatchObject({
			message: "OpenAI completion error: API Error",
			status: 500,
		})
	})
})

describe("cancelRequest", () => {
	it("aborts the request in flight", async () => {
		const handler = handlerFor()
		mocks.create.mockImplementationOnce(
			(_body, { signal }) =>
				new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
		)
		const pending = handler.completePrompt("p")
		handler.cancelRequest()
		await expect(pending).rejects.toThrow("aborted")
	})

	it.each([
		[false, 1],
		[true, 2],
	])("with destroyClient %s builds the client %i time(s) for two requests", async (destroyClient, clients) => {
		const handler = handlerFor()
		await handler.completePrompt("p")
		handler.cancelRequest(destroyClient)
		await handler.completePrompt("p")
		expect(OpenAI).toHaveBeenCalledTimes(clients)
	})
})

describe("getOpenAiModels", () => {
	const get = vi.mocked(axios.get)

	it.each([undefined, "", "  not a url  "])("returns no models without a usable base URL (%o)", async (baseUrl) => {
		expect(await getOpenAiModels(baseUrl, "key")).toEqual([])
		expect(get).not.toHaveBeenCalled()
	})

	it("requests the trimmed URL with the auth, the user's headers and the control timeout, and dedupes", async () => {
		get.mockResolvedValueOnce({ data: { data: [{ id: "gpt-4" }, { id: "gpt-4" }, { id: "o3" }] } })
		const models = await getOpenAiModels("  https://api.example.com/v1  ", "key", { "X-Team": "a" })

		expect(models).toEqual(["gpt-4", "o3"])
		expect(get).toHaveBeenCalledWith("https://api.example.com/v1/models", {
			timeout: 30_000,
			headers: { ...DEFAULT_HEADERS, "X-Team": "a", Authorization: "Bearer key" },
		})
	})

	it("sends no Authorization header without a key", async () => {
		get.mockResolvedValueOnce({ data: {} })
		expect(await getOpenAiModels("https://api.example.com/v1")).toEqual([])
		expect(get.mock.calls[0][1]!.headers).not.toHaveProperty("Authorization")
	})

	it.each([
		["https://api.example.com/v1/", "https://api.example.com/v1/models"],
		["https://api.example.com/v1///", "https://api.example.com/v1/models"],
		["http://localhost:8080/api/v1/?token=abc", "http://localhost:8080/api/v1/models?token=abc"],
	])("normalizes %s to %s without duplicate slashes", async (baseUrl, expectedUrl) => {
		get.mockResolvedValueOnce({ data: { data: [{ id: "local-model" }] } })
		expect(await getOpenAiModels(baseUrl, "key")).toEqual(["local-model"])
		expect(get).toHaveBeenCalledWith(expectedUrl, {
			timeout: 30_000,
			headers: { ...DEFAULT_HEADERS, Authorization: "Bearer key" },
		})
	})

	it("returns no models when the request fails", async () => {
		get.mockRejectedValueOnce(new Error("Network error"))
		expect(await getOpenAiModels("https://api.example.com/v1", "key")).toEqual([])
	})
})

describe("OpenAiHandler o-series matching and reasoningEffort", () => {
	it.each([
		["o1", true],
		["o3-mini", true],
		["openai/o4-mini", true],
		["foo1-model", false],
		["gpt-4o1-custom", false],
	])("routes %s to O3 family handler: %s", async (modelId, expectsDeveloperRole) => {
		const handler = new OpenAiHandler({
			openAiModelId: modelId,
			openAiApiKey: "test-key",
			openAiStreamingEnabled: false,
			reasoningEffort: "high",
		})
		const create = vi.fn().mockResolvedValue({
			choices: [{ message: { content: "ok" } }],
			usage: { prompt_tokens: 1, completion_tokens: 1 },
		})
		;(handler as any).client = { chat: { completions: { create } } }

		for await (const _ of handler.createMessage("sys", [{ role: "user", content: "hi" }])) {
			// consume
		}

		const params = create.mock.calls[0][0]
		if (expectsDeveloperRole) {
			expect(params.messages[0].role).toBe("developer")
			expect(params.reasoning_effort).toBe("high")
		} else {
			expect(params.messages[0].role).toBe("system")
		}
	})
})
