// cd src && ./node_modules/.bin/vitest run api/providers/__tests__/minimax.spec.ts
// Stream mapping and cost: transform/anthropic-stream.spec and the protocol characterization
// (MiniMax is one of its handlers, with the cache placement); the environment-details merge:
// transform/__tests__/minimax-format.spec. This spec covers what MiniMaxHandler adds: the
// endpoint, model selection, thinking and effort, tools and tool_choice, and completePrompt.

const mocks = vi.hoisted(() => ({ create: vi.fn() }))

vi.mock("@anthropic-ai/sdk", async () => {
	const { anthropicModuleMock } = await import("./provider-test-helpers")
	return anthropicModuleMock(mocks.create)
})

import { Anthropic } from "@anthropic-ai/sdk"
import type OpenAI from "openai"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"
import { minimaxDefaultModelId, minimaxModels } from "@tumble-code/types"

import { MiniMaxHandler } from "../minimax"
import { defaultAnthropicCreate } from "./provider-test-helpers"

function handlerFor(options: Partial<ApiHandlerOptions> = {}) {
	return new MiniMaxHandler({ minimaxApiKey: "test-minimax-key", ...options })
}

async function requestOf(
	options: Partial<ApiHandlerOptions> = {},
	metadata?: Parameters<MiniMaxHandler["createMessage"]>[2],
) {
	for await (const _chunk of handlerFor(options).createMessage(
		"System",
		[{ role: "user", content: "Hello" }],
		metadata,
	)) {
		// drain
	}
	return mocks.create.mock.calls.at(-1)!
}

function cappedMaxTokens(modelId: keyof typeof minimaxModels) {
	const info = minimaxModels[modelId]
	return Math.min(info.maxTokens, Math.ceil(info.contextWindow * 0.2))
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.create.mockImplementation(defaultAnthropicCreate)
})

describe("client", () => {
	// The settings schema allows only the two MiniMax /v1 URLs.
	it.each([
		[undefined, "https://api.minimax.io/anthropic"],
		["https://api.minimax.io/v1", "https://api.minimax.io/anthropic"],
		["https://api.minimaxi.com/v1", "https://api.minimaxi.com/anthropic"],
	] as const)("sends requests for %s to %s", (minimaxBaseUrl, baseURL) => {
		handlerFor({ minimaxBaseUrl })
		expect(vi.mocked(Anthropic).mock.calls.at(-1)![0]).toMatchObject({ baseURL, apiKey: "test-minimax-key" })
	})
})

describe("getModel", () => {
	it.each([
		["the default model without an id", undefined, minimaxDefaultModelId, minimaxDefaultModelId],
		["a known model", "MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash"],
	])("resolves %s", (_label, apiModelId, id, infoOf) => {
		const model = handlerFor({ apiModelId }).getModel()
		expect(model.id).toBe(id)
		expect(model.info).toEqual(minimaxModels[infoOf as keyof typeof minimaxModels])
	})
})

describe("createMessage request", () => {
	it("sends the capped max tokens and the cache marks, no temperature, with the task signal", async () => {
		const signal = new AbortController().signal
		const [body, requestOptions] = await requestOf(
			{ apiModelId: "MiniMax-M3", modelTemperature: 0.3 },
			{ taskId: "t", signal },
		)
		expect(body).toMatchObject({
			model: "MiniMax-M3",
			max_tokens: cappedMaxTokens("MiniMax-M3"),
			stream: true,
			system: [{ text: "System", type: "text", cache_control: { type: "ephemeral" } }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }] },
			],
		})
		expect(body.temperature).toBeUndefined()
		expect(requestOptions).toEqual({ signal })
	})

	// M3 thinks only when asked and has no depth control; M3.1-Flash always thinks (sending "disabled" is a 400)
	// and takes only the levels it lists, so a level left from another model is dropped (the API runs "max").
	it.each([
		["M3 without reasoning", { apiModelId: "MiniMax-M3" }, undefined, undefined],
		[
			"M3 with reasoning on",
			{ apiModelId: "MiniMax-M3", enableReasoningEffort: true, reasoningEffort: "high" },
			{ type: "adaptive" },
			undefined,
		],
		["M3.1-Flash without a level", { apiModelId: "MiniMax-M3.1-Flash" }, undefined, undefined],
		[
			"M3.1-Flash at low",
			{ apiModelId: "MiniMax-M3.1-Flash", reasoningEffort: "low" },
			undefined,
			{ effort: "low" },
		],
		[
			"M3.1-Flash at xhigh with reasoning off",
			{ apiModelId: "MiniMax-M3.1-Flash", enableReasoningEffort: false, reasoningEffort: "xhigh" },
			undefined,
			{ effort: "xhigh" },
		],
		[
			"M3.1-Flash with a level it lacks",
			{ apiModelId: "MiniMax-M3.1-Flash", reasoningEffort: "minimal" },
			undefined,
			undefined,
		],
	] as const)("sends thinking and effort for %s", async (_label, options, thinking, outputConfig) => {
		const [body] = await requestOf(options)
		expect(body.thinking).toEqual(thinking)
		expect(body.output_config).toEqual(outputConfig)
	})

	it("converts the tools", async () => {
		const tools = [
			{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } },
		] as OpenAI.Chat.ChatCompletionTool[]
		const [body] = await requestOf({}, { taskId: "t", tools })
		expect(body.tools.map((tool: { name: string }) => tool.name)).toEqual(["read_file"])
	})

	it.each([
		["auto without a choice", undefined, { type: "auto", disable_parallel_tool_use: false }],
		["nothing for none", "none", undefined],
		["auto", "auto", { type: "auto", disable_parallel_tool_use: false }],
		["any for required", "required", { type: "any", disable_parallel_tool_use: false }],
		[
			"the named tool",
			{ type: "function", function: { name: "read_file" } },
			{ type: "tool", name: "read_file", disable_parallel_tool_use: false },
		],
		["auto for an unknown string", "sometimes", { type: "auto", disable_parallel_tool_use: false }],
		["auto for an unknown object", { type: "custom" }, { type: "auto", disable_parallel_tool_use: false }],
	])("maps tool_choice to %s", async (_label, tool_choice, expected) => {
		const [body] = await requestOf({}, { taskId: "t", tool_choice: tool_choice as any })
		expect(body.tool_choice).toEqual(expected)
	})
})

describe("completePrompt", () => {
	// The same thinking, effort and capped max tokens as createMessage.
	it.each([
		[
			"M3.1-Flash with the chosen effort",
			{ apiModelId: "MiniMax-M3.1-Flash", reasoningEffort: "medium" },
			{
				model: "MiniMax-M3.1-Flash",
				max_tokens: cappedMaxTokens("MiniMax-M3.1-Flash"),
				output_config: { effort: "medium" },
			},
		],
		[
			"M3 with reasoning on",
			{ apiModelId: "MiniMax-M3", enableReasoningEffort: true },
			{ model: "MiniMax-M3", max_tokens: cappedMaxTokens("MiniMax-M3"), thinking: { type: "adaptive" } },
		],
	])("sends one user message for %s and returns the text with usage", async (_label, options, expected) => {
		const result = await handlerFor({
			...(options as Partial<ApiHandlerOptions>),
			modelTemperature: 0.4,
		}).completePromptWithUsage("Test prompt")
		expect(result).toMatchObject({ text: "Test response", usage: { inputTokens: 10, outputTokens: 5 } })
		expect(mocks.create.mock.calls.at(-1)![0]).toEqual({
			...expected,
			messages: [{ role: "user", content: "Test prompt" }],
			stream: false,
		})
	})

	it("returns empty text without a text block", async () => {
		mocks.create.mockResolvedValueOnce({ content: [{ type: "thinking", thinking: "x" }] })
		expect(await handlerFor().completePrompt("p")).toBe("")
	})
})
