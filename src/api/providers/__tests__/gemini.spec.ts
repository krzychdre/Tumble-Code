// cd src && ./node_modules/.bin/vitest run api/providers/__tests__/gemini.spec.ts
// The stream mapping and the request contents are pinned against the real @google/genai client
// by gemini-wire-characterization, tool schemas and tool_choice by gemini-handler.spec. This
// spec covers model selection, the price, completePrompt and the error paths.

const mocks = vi.hoisted(() => ({ captureException: vi.fn() }))

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: { instance: { captureException: mocks.captureException } },
}))

import { t } from "i18next"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"
import { type ModelInfo, geminiDefaultModelId, geminiModels } from "@tumble-code/types"

import { GeminiHandler, resolveGeminiModel } from "../gemini"

function handlerFor(options: Partial<ApiHandlerOptions> = {}) {
	const handler = new GeminiHandler({ geminiApiKey: "test-key", apiModelId: geminiDefaultModelId, ...options })
	const models = { generateContentStream: vi.fn(), generateContent: vi.fn() }
	handler["client"] = { models } as any
	return { handler, models }
}

beforeEach(() => {
	vi.clearAllMocks()
})

describe("getModel", () => {
	it.each([
		["an unknown id", "invalid-model"],
		["a custom id (#227)", "gemini-9.9-nonexistent"],
		["an inherited object key", "toString"],
	])("keeps %s with the default model's limits and no prices", (_label, apiModelId) => {
		const { id, info } = handlerFor({ apiModelId }).handler.getModel()
		expect(id).toBe(apiModelId)
		expect(info.contextWindow).toBe(geminiModels[geminiDefaultModelId].contextWindow)
		expect([info.inputPrice, info.outputPrice, info.cacheReadsPrice, info.cacheWritesPrice, info.tiers]).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
		])
	})

	it("prefers the edit tool over apply_diff, once", () => {
		const { info } = handlerFor().handler.getModel()
		expect(info.excludedTools!.filter((tool) => tool === "apply_diff")).toEqual(["apply_diff"])
		expect(info.includedTools!.filter((tool) => tool === "edit")).toEqual(["edit"])
	})

	// The Gemini API documents low, medium and high for 2.5 Flash; a stored `minimal` falls back.
	it("sends the model's default level instead of a level the model does not take", () => {
		const { reasoning } = handlerFor({
			apiModelId: "gemini-2.5-flash",
			reasoningEffort: "minimal",
		}).handler.getModel()
		expect(reasoning).toEqual({ thinkingLevel: "medium", includeThoughts: true })
	})

	// The "Controlling thinking" table of ai.google.dev/gemini-api/docs/thinking; the alias
	// gemini-flash-latest points to gemini-3-flash-preview (changelog, 2026-01-21).
	it.each([
		["gemini-3.5-flash-lite", "minimal"],
		["gemini-3.1-flash-lite", "minimal"],
		["gemini-3.1-pro-preview", "high"],
		["gemini-3-flash-preview", "high"],
		["gemini-flash-latest", "high"],
		["gemini-flash-lite-latest", "low"],
	])("sends %s's default thinking level %s when none is chosen", (apiModelId, thinkingLevel) => {
		const { reasoning } = handlerFor({ apiModelId }).handler.getModel()
		expect(reasoning).toEqual({ thinkingLevel, includeThoughts: true })
	})

	it("reports the same model without building a handler", () => {
		const options = { apiModelId: "gemini-4-hydrogen" }
		const { id, info } = handlerFor(options).handler.getModel()
		expect(resolveGeminiModel(options)).toEqual({ id, info })
	})
})

describe("calculateCost", () => {
	const info: ModelInfo = {
		inputPrice: 1,
		outputPrice: 4,
		cacheReadsPrice: 0.25,
		contextWindow: 1_000_000,
		supportsPromptCache: true,
	}
	const cost = (tokens: Partial<Parameters<GeminiHandler["calculateCost"]>[0]>, modelInfo = info) =>
		handlerFor().handler.calculateCost({ info: modelInfo, inputTokens: 0, outputTokens: 0, ...tokens })

	it.each([
		["input and output", { inputTokens: 1_000_000, outputTokens: 1_000_000 }, 5],
		// Cached tokens are part of the prompt count (the OpenAI protocol).
		["cache reads inside the input", { inputTokens: 1_000_000, cacheReadTokens: 400_000 }, 0.6 + 0.1],
		["thinking tokens as output", { outputTokens: 500_000, reasoningTokens: 500_000 }, 4],
		["no tokens", {}, 0],
	])("prices %s", (_label, tokens, expected) => {
		expect(cost(tokens)).toBeCloseTo(expected, 10)
	})

	it("is unknown without an output price", () => {
		expect(cost({ inputTokens: 1000 }, { ...info, outputPrice: undefined })).toBeUndefined()
	})
})

describe("createMessage", () => {
	it("sends the system instruction, the default temperature, the base URL and the task signal", async () => {
		const { handler, models } = handlerFor({
			apiModelId: "gemini-3.1-pro-preview",
			googleGeminiBaseUrl: "https://proxy.example.com",
		})
		models.generateContentStream.mockResolvedValue((async function* () {})())
		const signal = new AbortController().signal
		for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Hi" }], {
			taskId: "t",
			signal,
		})) {
			// drain
		}
		expect(models.generateContentStream.mock.calls[0][0]).toMatchObject({
			model: "gemini-3.1-pro-preview",
			config: {
				systemInstruction: "System",
				temperature: 1,
				httpOptions: { baseUrl: "https://proxy.example.com" },
				abortSignal: signal,
			},
		})
	})

	// Gemini 4, and from 3.6 Flash and 3.5 Flash-Lite on, ignore temperature (whats-new-gemini-3.6).
	it.each(["gemini-4-neon", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"])(
		"sends no temperature to %s, even a configured one",
		async (apiModelId) => {
			const { handler, models } = handlerFor({ apiModelId, modelTemperature: 0.4 })
			models.generateContentStream.mockResolvedValue((async function* () {})())
			for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Hi" }])) {
				// drain
			}
			expect(models.generateContentStream.mock.calls[0][0].config.temperature).toBeUndefined()
		},
	)

	it("reads text from a chunk without candidates and prices the last usage", async () => {
		const { handler, models } = handlerFor()
		models.generateContentStream.mockResolvedValue(
			(async function* () {
				yield { text: "Hello" }
				yield { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 2 } }
			})(),
		)
		const chunks = []
		for await (const chunk of handler.createMessage("s", [])) {
			chunks.push(chunk)
		}
		const info = handler.getModel().info
		expect(chunks).toEqual([
			{ type: "text", text: "Hello" },
			{
				type: "usage",
				inputTokens: 10,
				outputTokens: 5,
				cacheReadTokens: undefined,
				reasoningTokens: 2,
				totalCost: handler.calculateCost({ info, inputTokens: 10, outputTokens: 5, reasoningTokens: 2 }),
			},
		])
	})

	it("reports a failure to telemetry and throws the translated message", async () => {
		const { handler, models } = handlerFor()
		models.generateContentStream.mockRejectedValue(new Error("Gemini API error"))
		await expect(handler.createMessage("s", []).next()).rejects.toThrow(
			t("common:errors.gemini.generate_stream", { error: "Gemini API error" }),
		)
		expect(mocks.captureException.mock.calls[0][0]).toMatchObject({
			message: "Gemini API error",
			provider: "Gemini",
			modelId: geminiDefaultModelId,
			operation: "createMessage",
		})
	})

	it("uses monotonic fallback tool call ids across turns and prefers native ids with round-trip", async () => {
		const { handler, models } = handlerFor()
		models.generateContentStream
			.mockResolvedValueOnce(
				(async function* () {
					yield {
						candidates: [
							{
								content: {
									parts: [
										{ functionCall: { name: "read_file", args: undefined } },
										{ functionCall: { id: "native-42", name: "list_files", args: { path: "." } } },
									],
								},
							},
						],
					}
				})(),
			)
			.mockResolvedValueOnce(
				(async function* () {
					yield {
						candidates: [
							{
								content: {
									parts: [{ functionCall: { name: "read_file", args: { path: "b.ts" } } }],
								},
							},
						],
					}
				})(),
			)

		const turn1 = []
		for await (const chunk of handler.createMessage("s", [{ role: "user", content: "go" }])) {
			turn1.push(chunk)
		}
		expect(turn1).toEqual([
			{ type: "tool_call_partial", index: 0, id: "read_file-0", name: "read_file", arguments: undefined },
			{ type: "tool_call_partial", index: 0, id: "read_file-0", name: undefined, arguments: "{}" },
			{ type: "tool_call_partial", index: 1, id: "native-42", name: "list_files", arguments: undefined },
			{ type: "tool_call_partial", index: 1, id: "native-42", name: undefined, arguments: '{"path":"."}' },
		])

		const turn2 = []
		for await (const chunk of handler.createMessage("s", [
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [
					{ type: "tool_use", id: "read_file-0", name: "read_file", input: {} },
					{ type: "tool_use", id: "native-42", name: "list_files", input: { path: "." } },
				],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "read_file-0", content: "a" },
					{ type: "tool_result", tool_use_id: "native-42", content: "b" },
				],
			},
		])) {
			turn2.push(chunk)
		}

		expect(turn2).toEqual([
			{ type: "tool_call_partial", index: 0, id: "read_file-1", name: "read_file", arguments: undefined },
			{ type: "tool_call_partial", index: 0, id: "read_file-1", name: undefined, arguments: '{"path":"b.ts"}' },
		])

		const sentContents = models.generateContentStream.mock.calls[1][0].contents
		expect(sentContents[1].parts[0].functionCall.id).toBeUndefined()
		expect(sentContents[1].parts[1].functionCall.id).toBe("native-42")
		expect(sentContents[2].parts[0].functionResponse.id).toBeUndefined()
		expect(sentContents[2].parts[1].functionResponse.id).toBe("native-42")
	})

	it("merges consecutive messages with the same role", async () => {
		const { handler, models } = handlerFor()
		models.generateContentStream.mockResolvedValue((async function* () {})())

		for await (const _chunk of handler.createMessage("s", [
			{ role: "user", content: "first" },
			{ role: "user", content: "second" },
			{ role: "assistant", content: "reply1" },
			{ role: "assistant", content: "reply2" },
		])) {
			// drain
		}

		expect(models.generateContentStream.mock.calls[0][0].contents).toEqual([
			{ role: "user", parts: [{ text: "first" }, { text: "second" }] },
			{ role: "model", parts: [{ text: "reply1" }, { text: "reply2" }] },
		])
	})

	it.each(["MALFORMED_FUNCTION_CALL", "SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"])(
		"throws when stream emits no text or tool calls and finishes with %s",
		async (finishReason) => {
			const { handler, models } = handlerFor()
			models.generateContentStream.mockResolvedValue(
				(async function* () {
					yield {
						candidates: [{ content: { parts: [{ text: "hmm", thought: true }] }, finishReason }],
					}
				})(),
			)

			await expect(async () => {
				for await (const _chunk of handler.createMessage("s", [])) {
					// drain
				}
			}).rejects.toThrow(
				t("common:errors.gemini.generate_stream", {
					error: `Stream finished without output (finishReason: ${finishReason})`,
				}),
			)
			expect(mocks.captureException.mock.calls[0][0]).toMatchObject({
				message: `Stream finished without output (finishReason: ${finishReason})`,
				provider: "Gemini",
				modelId: geminiDefaultModelId,
				operation: "createMessage",
			})
		},
	)

	it("does not throw when stream emits text before an abnormal finishReason", async () => {
		const { handler, models } = handlerFor()
		models.generateContentStream.mockResolvedValue(
			(async function* () {
				yield {
					candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: "SAFETY" }],
				}
			})(),
		)

		const chunks = []
		for await (const chunk of handler.createMessage("s", [])) {
			chunks.push(chunk)
		}
		expect(chunks).toEqual([
			{ type: "text", text: "partial" },
			{ type: "finish_reason", finishReason: "SAFETY" },
		])
	})
})

describe("completePrompt", () => {
	// The same thinking and output settings as createMessage: the model keeps its own output limit.
	it.each([
		[
			"an effort model with a thinking level",
			{ apiModelId: "gemini-3.1-pro-preview", reasoningEffort: "high" as const, modelMaxTokens: 1000 },
			{ thinkingConfig: { thinkingLevel: "high", includeThoughts: true }, maxOutputTokens: 65_536 },
		],
		[
			"a model with thinking off",
			{ apiModelId: "gemini-flash-lite-latest", reasoningEffort: "disable" as const, modelMaxTokens: 10_000 },
			{ thinkingConfig: undefined, maxOutputTokens: 65_536 },
		],
	])("sends the profile's settings for %s and returns the text with usage", async (_label, options, sent) => {
		const { handler, models } = handlerFor({ ...options, modelTemperature: 0.4 })
		models.generateContent.mockResolvedValue({
			text: "Test response",
			usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 },
		})
		expect(await handler.completePromptWithUsage("Test prompt")).toMatchObject({
			text: "Test response",
			usage: { inputTokens: 3, outputTokens: 2 },
		})
		expect(models.generateContent).toHaveBeenCalledWith({
			model: options.apiModelId,
			contents: [{ role: "user", parts: [{ text: "Test prompt" }] }],
			config: { httpOptions: undefined, temperature: 0.4, ...sent },
		})
	})

	it("appends the grounding sources as citations", async () => {
		const { handler, models } = handlerFor()
		models.generateContent.mockResolvedValue({
			text: "Answer",
			candidates: [
				{
					groundingMetadata: {
						groundingChunks: [
							{ web: { uri: "https://a.example" } },
							{ web: null },
							{ web: { uri: "https://b.example" } },
						],
					},
				},
			],
		})
		expect(await handler.completePrompt("p")).toBe(
			`Answer\n\n${t("common:errors.gemini.sources")} [1](https://a.example), [2](https://b.example)`,
		)
	})

	it("returns empty text without an answer or sources", async () => {
		const { handler, models } = handlerFor()
		models.generateContent.mockResolvedValue({ candidates: [{ groundingMetadata: { groundingChunks: [] } }] })
		expect(await handler.completePrompt("p")).toBe("")
	})

	it("reports a failure to telemetry and throws the translated message", async () => {
		const { handler, models } = handlerFor()
		models.generateContent.mockRejectedValue(new Error("Gemini completion error"))
		await expect(handler.completePrompt("p")).rejects.toThrow(
			t("common:errors.gemini.generate_complete_prompt", { error: "Gemini completion error" }),
		)
		expect(mocks.captureException.mock.calls[0][0]).toMatchObject({ operation: "completePrompt" })
	})

	it("forwards abortSignal and picks the lowest supported thinking level when reasoning is low", async () => {
		const { handler, models } = handlerFor({
			apiModelId: "gemini-3.1-pro-preview",
			reasoningEffort: "high",
		})
		models.generateContent.mockResolvedValue({ text: "ok" })
		const signal = new AbortController().signal

		await handler.completePromptWithUsage("p", { signal, reasoning: "low" })

		expect(models.generateContent).toHaveBeenCalledWith({
			model: "gemini-3.1-pro-preview",
			contents: [{ role: "user", parts: [{ text: "p" }] }],
			config: {
				httpOptions: undefined,
				thinkingConfig: { thinkingLevel: "low", includeThoughts: true },
				maxOutputTokens: 65_536,
				temperature: 1,
				abortSignal: signal,
			},
		})
	})

	it("picks minimal when supported and reasoning is low", async () => {
		const { handler, models } = handlerFor({
			apiModelId: "gemini-3.1-flash-lite",
			reasoningEffort: "high",
		})
		models.generateContent.mockResolvedValue({ text: "ok" })

		await handler.completePromptWithUsage("p", { reasoning: "low" })

		expect(models.generateContent.mock.calls[0][0].config.thinkingConfig).toEqual({
			thinkingLevel: "minimal",
			includeThoughts: true,
		})
	})

	it("applies low thinking level even when thinkingConfig is undefined", async () => {
		const { handler, models } = handlerFor({
			apiModelId: "gemini-3.1-pro-preview",
			reasoningEffort: "disable",
		})
		models.generateContent.mockResolvedValue({ text: "ok" })

		await handler.completePromptWithUsage("p", { reasoning: "low" })

		expect(models.generateContent.mock.calls[0][0].config.thinkingConfig).toEqual({
			thinkingLevel: "low",
		})
	})
})
