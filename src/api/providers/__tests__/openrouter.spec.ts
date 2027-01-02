// pnpm --filter roo-cline test api/providers/__tests__/openrouter.spec.ts

vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn().mockReturnValue(600_000),
}))

vitest.mock("vscode", () => ({}))

import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import { OpenRouterHandler } from "../openrouter"
import { isRetryableApiError } from "../../apiErrors"
import { ApiHandlerOptions } from "@tumble-code/core/browser"
import { openRouterDefaultModelId, openRouterDefaultModelInfo } from "@tumble-code/types"
import { Package } from "../../../shared/package"
import { wireCaptureFetch } from "../utils/wire-capture"

vitest.mock("openai")
vitest.mock("delay", () => ({ default: vitest.fn(() => Promise.resolve()) }))

const mockCaptureException = vitest.fn()

vitest.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureException: (...args: unknown[]) => mockCaptureException(...args),
		},
	},
}))

vitest.mock("../fetchers/modelCache", () => ({
	getModels: vitest.fn().mockImplementation(() => {
		return Promise.resolve({
			"anthropic/claude-sonnet-4.6": {
				maxTokens: 8192,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: "Claude Sonnet 4.6",
				thinking: false,
			},
			"anthropic/claude-3.7-sonnet:thinking": {
				maxTokens: 128000,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: "Claude 3.7 Sonnet with thinking",
			},
			"google/gemini-3-pro-preview": {
				maxTokens: 65536,
				contextWindow: 1048576,
				supportsImages: true,
				supportsPromptCache: false,
				inputPrice: 2,
				outputPrice: 12,
				description: "Gemini 3 Pro Preview",
			},
			"openai/gpt-4o": {
				maxTokens: 16384,
				contextWindow: 128000,
				supportsImages: true,
				supportsPromptCache: false,
				inputPrice: 2.5,
				outputPrice: 10,
				description: "GPT-4o",
			},
			"openai/o1": {
				maxTokens: 100000,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: false,
				inputPrice: 15,
				outputPrice: 60,
				description: "OpenAI o1",
				excludedTools: ["existing_excluded"],
				includedTools: ["existing_included"],
			},
		})
	}),
}))

describe("OpenRouterHandler", () => {
	const mockOptions: ApiHandlerOptions = {
		openRouterApiKey: "test-key",
		openRouterModelId: "anthropic/claude-sonnet-4.6",
	}

	beforeEach(() => vitest.clearAllMocks())

	it("initializes with correct options", () => {
		const handler = new OpenRouterHandler(mockOptions)
		expect(handler).toBeInstanceOf(OpenRouterHandler)

		expect(OpenAI).toHaveBeenCalledWith({
			baseURL: "https://openrouter.ai/api/v1",
			apiKey: mockOptions.openRouterApiKey,
			defaultHeaders: {
				"HTTP-Referer": "https://github.com/krzychdre/Tumble-Code",
				"X-Title": "Tumble Code",
				"User-Agent": `TumbleCode/${Package.version}`,
			},
			timeout: 600_000,
			fetch: wireCaptureFetch,
		})
	})

	describe("fetchModel", () => {
		it("returns correct model info when options are provided", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const result = await handler.fetchModel()

			expect(result).toMatchObject({
				id: mockOptions.openRouterModelId,
				maxTokens: 8192,
				temperature: 0,
				reasoningEffort: undefined,
				topP: undefined,
			})
		})

		it("returns default model info when options are not provided", async () => {
			const handler = new OpenRouterHandler({})
			const result = await handler.fetchModel()
			expect(result.id).toBe(openRouterDefaultModelId)
			expect(result.info).toEqual(openRouterDefaultModelInfo)
			// The fetched list has no entry for it yet: the Claude 5 contract still applies.
			expect(result.temperature).toBeUndefined()
			expect(result.maxTokens).toBe(8192)
		})

		it("gives an id missing from the fetched list a plain stand-in, not the default's Claude 5 info", async () => {
			const handler = new OpenRouterHandler({ openRouterModelId: "openai/gpt-api6" })
			const result = await handler.fetchModel()
			expect(result.id).toBe("openai/gpt-api6")
			expect(result.info.supportsTemperature).toBeUndefined()
			expect(result.info.supportsReasoningBinary).toBeUndefined()
			expect(result.info.inputPrice).toBe(3)
			expect(result.temperature).toBe(0)
		})

		it("honors custom maxTokens for thinking models", async () => {
			const handler = new OpenRouterHandler({
				openRouterApiKey: "test-key",
				openRouterModelId: "anthropic/claude-3.7-sonnet:thinking",
				modelMaxTokens: 32_768,
				modelMaxThinkingTokens: 16_384,
			})

			const result = await handler.fetchModel()
			// With the new clamping logic, 128000 tokens (64% of 200000 context window)
			// gets clamped to 20% of context window: 200000 * 0.2 = 40000
			expect(result.maxTokens).toBe(40000)
			expect(result.reasoningBudget).toBeUndefined()
			expect(result.temperature).toBe(0)
		})

		it("does not honor custom maxTokens for non-thinking models", async () => {
			const handler = new OpenRouterHandler({
				...mockOptions,
				modelMaxTokens: 32_768,
				modelMaxThinkingTokens: 16_384,
			})

			const result = await handler.fetchModel()
			expect(result.maxTokens).toBe(8192)
			expect(result.reasoningBudget).toBeUndefined()
			expect(result.temperature).toBe(0)
		})

		it("adds excludedTools and includedTools for OpenAI models", async () => {
			const handler = new OpenRouterHandler({
				openRouterApiKey: "test-key",
				openRouterModelId: "openai/gpt-4o",
			})

			const result = await handler.fetchModel()
			expect(result.id).toBe("openai/gpt-4o")
			expect(result.info.excludedTools).toContain("apply_diff")
			expect(result.info.excludedTools).toContain("write_to_file")
			expect(result.info.includedTools).toContain("apply_patch")
		})

		it("merges excludedTools and includedTools with existing values for OpenAI models", async () => {
			const handler = new OpenRouterHandler({
				openRouterApiKey: "test-key",
				openRouterModelId: "openai/o1",
			})

			const result = await handler.fetchModel()
			expect(result.id).toBe("openai/o1")
			// Should have the new exclusions
			expect(result.info.excludedTools).toContain("apply_diff")
			expect(result.info.excludedTools).toContain("write_to_file")
			// Should preserve existing exclusions
			expect(result.info.excludedTools).toContain("existing_excluded")
			// Should have the new inclusions
			expect(result.info.includedTools).toContain("apply_patch")
			// Should preserve existing inclusions
			expect(result.info.includedTools).toContain("existing_included")
		})

		it("does not add excludedTools or includedTools for non-OpenAI models", async () => {
			const handler = new OpenRouterHandler({
				openRouterApiKey: "test-key",
				openRouterModelId: "anthropic/claude-sonnet-4.6",
			})

			const result = await handler.fetchModel()
			expect(result.id).toBe("anthropic/claude-sonnet-4.6")
			// Should NOT have the tool exclusions/inclusions
			expect(result.info.excludedTools).toBeUndefined()
			expect(result.info.includedTools).toBeUndefined()
		})
	})

	describe("createMessage", () => {
		it("generates correct stream chunks", async () => {
			const handler = new OpenRouterHandler(mockOptions)

			const mockStream = {
				async *[Symbol.asyncIterator]() {
					yield {
						id: mockOptions.openRouterModelId,
						choices: [{ delta: { content: "test response" } }],
					}
					yield {
						id: "test-id",
						choices: [{ delta: {} }],
						usage: { prompt_tokens: 10, completion_tokens: 20, cost: 0.001 },
					}
				},
			}

			// Mock OpenAI chat.completions.create
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)

			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const systemPrompt = "test system prompt"
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user" as const, content: "test message" }]

			const generator = handler.createMessage(systemPrompt, messages)
			const chunks = []

			for await (const chunk of generator) {
				chunks.push(chunk)
			}

			// Verify stream chunks
			expect(chunks).toHaveLength(2) // One text chunk and one usage chunk
			expect(chunks[0]).toEqual({ type: "text", text: "test response" })
			expect(chunks[1]).toEqual({ type: "usage", inputTokens: 10, outputTokens: 20, totalCost: 0.001 })

			// Verify OpenAI client was called with correct parameters.
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					max_tokens: 8192,
					messages: [
						{
							content: [
								{ cache_control: { type: "ephemeral" }, text: "test system prompt", type: "text" },
							],
							role: "system",
						},
						{
							content: [{ cache_control: { type: "ephemeral" }, text: "test message", type: "text" }],
							role: "user",
						},
					],
					model: "anthropic/claude-sonnet-4.6",
					stream: true,
					stream_options: { include_usage: true },
					temperature: 0,
					top_p: undefined,
				}),
				{ headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } },
			)
		})

		it("reports cache writes and reads from the documented usage block, with the reported cost unchanged", async () => {
			// https://openrouter.ai/docs/use-cases/usage-accounting: cached_tokens are
			// read from the cache, cache_write_tokens written to it; cost is what the
			// account was charged.
			const handler = new OpenRouterHandler(mockOptions)

			const mockStream = {
				async *[Symbol.asyncIterator]() {
					yield { id: "test-id", choices: [{ delta: { content: "hi" } }] }
					yield {
						id: "test-id",
						choices: [{ delta: {}, finish_reason: "stop" }],
						usage: {
							prompt_tokens: 194,
							completion_tokens: 2,
							completion_tokens_details: { reasoning_tokens: 0 },
							prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 100, audio_tokens: 0 },
							total_tokens: 196,
							cost: 0.00095,
							cost_details: { upstream_inference_cost: null },
						},
					}
				},
			}

			;(OpenAI as any).prototype.chat = {
				completions: { create: vitest.fn().mockResolvedValue(mockStream) },
			} as any

			const chunks = []
			for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
				chunks.push(chunk)
			}

			const usage = chunks.find((chunk) => chunk.type === "usage")
			expect(usage).toEqual({
				type: "usage",
				inputTokens: 194,
				outputTokens: 2,
				cacheReadTokens: 40,
				cacheWriteTokens: 100,
				reasoningTokens: 0,
				totalCost: 0.00095,
			})
		})

		it("adds cache control for supported models", async () => {
			const handler = new OpenRouterHandler({
				...mockOptions,
				openRouterModelId: "anthropic/claude-sonnet-4.6",
			})

			const mockStream = {
				async *[Symbol.asyncIterator]() {
					yield {
						id: "test-id",
						choices: [{ delta: { content: "test response" } }],
					}
				},
			}

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: "message 1" },
				{ role: "assistant", content: "response 1" },
				{ role: "user", content: "message 2" },
			]

			await handler.createMessage("test system", messages).next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					messages: expect.arrayContaining([
						expect.objectContaining({
							role: "system",
							content: expect.arrayContaining([
								expect.objectContaining({ cache_control: { type: "ephemeral" } }),
							]),
						}),
					]),
				}),
				{ headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } },
			)
		})

		// Adaptive-thinking Claude (the default Opus 5.5): OpenRouter ignores a token budget and
		// maps reasoning.effort to Anthropic's output_config.effort.
		it("sends an adaptive Claude model the chosen effort, not a budget", async () => {
			const handler = new OpenRouterHandler({
				openRouterApiKey: "test-key",
				enableReasoningEffort: true,
				reasoningEffort: "high",
			})
			const mockCreate = vitest.fn().mockResolvedValue({ async *[Symbol.asyncIterator]() {} })
			;(OpenAI as any).prototype.chat = { completions: { create: mockCreate } } as any

			await handler.createMessage("test system", [{ role: "user", content: "hi" }]).next()

			expect(mockCreate.mock.calls[0][0].reasoning).toEqual({ effort: "high" })
		})

		it("handles API errors and captures telemetry", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockStream = {
				async *[Symbol.asyncIterator]() {
					yield { error: { message: "API Error", code: 500 } }
				},
			}

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("OpenRouter API Error 500: API Error")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "API Error",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
					errorCode: 500,
					status: 500,
				}),
			)
		})

		it("captures telemetry when createMessage throws an exception", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockCreate = vitest.fn().mockRejectedValue(new Error("Connection failed"))
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow()

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Connection failed",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
				}),
			)
		})

		it("passes SDK exceptions with status 429 to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Rate limit exceeded: free-models-per-day") as any
			error.status = 429

			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("Rate limit exceeded")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Rate limit exceeded: free-models-per-day",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
				}),
			)
		})

		it("passes SDK exceptions with 429 in message to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("429 Rate limit exceeded: free-models-per-day")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("429 Rate limit exceeded")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "429 Rate limit exceeded: free-models-per-day",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
				}),
			)
		})

		it("passes SDK exceptions containing 'rate limit' to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Request failed due to rate limit")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("rate limit")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Request failed due to rate limit",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
				}),
			)
		})

		it("passes 429 rate limit errors from stream to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockStream = {
				async *[Symbol.asyncIterator]() {
					yield { error: { message: "Rate limit exceeded", code: 429 } }
				},
			}

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("OpenRouter API Error 429: Rate limit exceeded")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Rate limit exceeded",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
					errorCode: 429,
					status: 429,
				}),
			)
		})

		it("yields finish_reason chunk when finish_reason is tool_calls", async () => {
			const handler = new OpenRouterHandler(mockOptions)

			const mockStream = {
				async *[Symbol.asyncIterator]() {
					yield {
						id: "test-id",
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: "call_openrouter_test",
											function: { name: "read_file", arguments: '{"path":"test.ts"}' },
										},
									],
								},
								index: 0,
							},
						],
					}
					yield {
						id: "test-id",
						choices: [
							{
								delta: {},
								finish_reason: "tool_calls",
								index: 0,
							},
						],
						usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
					}
				},
			}

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			const chunks = []

			for await (const chunk of generator) {
				chunks.push(chunk)
			}

			// Should have tool_call_partial and finish_reason (not tool_call_end, providers no longer call processFinishReason)
			const partialChunks = chunks.filter((chunk) => chunk.type === "tool_call_partial")
			const finishReasonChunks = chunks.filter((chunk) => chunk.type === "finish_reason")

			expect(partialChunks).toHaveLength(1)
			expect(finishReasonChunks).toHaveLength(1)
			expect(finishReasonChunks[0].finishReason).toBe("tool_calls")
		})
	})

	describe("Gemini tool calls get a skip-validation encrypted reasoning block", () => {
		const geminiOptions: ApiHandlerOptions = { ...mockOptions, openRouterModelId: "google/gemini-3-pro-preview" }

		async function sentMessages(messages: Anthropic.Messages.MessageParam[]) {
			const handler = new OpenRouterHandler(geminiOptions)
			const mockCreate = vitest.fn().mockResolvedValue({
				async *[Symbol.asyncIterator]() {
					yield { id: "test-id", choices: [{ delta: { content: "ok" } }] }
				},
			})
			;(OpenAI as any).prototype.chat = { completions: { create: mockCreate } } as any
			await handler.createMessage("test system", messages).next()
			return mockCreate.mock.calls[0][0].messages as Array<Record<string, unknown>>
		}

		const toolTurn = (reasoningDetails: unknown[]): Anthropic.Messages.MessageParam[] => [
			{ role: "user", content: "read it" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.ts" } }],
				reasoning_details: reasoningDetails,
			} as Anthropic.Messages.MessageParam,
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "file" }] },
		]

		it("appends one fake encrypted block keyed to the first tool call when none is present", async () => {
			const textDetail = { type: "reasoning.text", text: "thinking", id: "call_1", format: "google-gemini-v1" }
			const sent = await sentMessages(toolTurn([textDetail]))
			const assistant = sent.find((m) => m.role === "assistant")

			expect(assistant?.tool_calls).toEqual([
				{
					id: "call_1",
					type: "function",
					function: { name: "read_file", arguments: '{"path":"a.ts"}' },
				},
			])
			expect(assistant?.reasoning_details).toEqual([
				{ type: "reasoning.text", text: "thinking", id: "call_1", format: "google-gemini-v1", index: 0 },
				{
					type: "reasoning.encrypted",
					data: "skip_thought_signature_validator",
					id: "call_1",
					format: "google-gemini-v1",
					index: 0,
				},
			])
		})

		it("leaves the message alone when it already carries an encrypted block", async () => {
			const encrypted = { type: "reasoning.encrypted", data: "real-signature", id: "call_1", index: 0 }
			const sent = await sentMessages(toolTurn([encrypted]))
			const assistant = sent.find((m) => m.role === "assistant")

			expect(assistant?.reasoning_details).toEqual([encrypted])
		})
	})

	describe("completePrompt", () => {
		it("returns correct response", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockResponse = { choices: [{ message: { content: "test completion" } }] }

			const mockCreate = vitest.fn().mockResolvedValue(mockResponse)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const result = await handler.completePrompt("test prompt")

			expect(result).toBe("test completion")

			expect(mockCreate).toHaveBeenCalledWith(
				{
					model: mockOptions.openRouterModelId,
					max_tokens: 8192,
					temperature: 0,
					messages: [{ role: "user", content: "test prompt" }],
					stream: false,
				},
				{ headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } },
			)
		})

		it("handles API errors and captures telemetry", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockError = {
				error: {
					message: "API Error",
					code: 500,
				},
			}

			const mockCreate = vitest.fn().mockResolvedValue(mockError)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("OpenRouter API Error 500: API Error")

			// Verify telemetry was captured
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "API Error",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
					errorCode: 500,
					status: 500,
				}),
			)
		})

		it("handles unexpected errors and captures telemetry", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Unexpected error")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("Unexpected error")

			// Verify telemetry was captured (filtering now happens inside PostHogTelemetryClient)
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Unexpected error",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
				}),
			)
		})

		it("passes SDK exceptions with status 429 to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Rate limit exceeded: free-models-per-day") as any
			error.status = 429
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("Rate limit exceeded")

			// captureException is called, but PostHogTelemetryClient filters out 429 errors internally
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Rate limit exceeded: free-models-per-day",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
				}),
			)
		})

		it("passes SDK exceptions with 429 in message to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("429 Rate limit exceeded: free-models-per-day")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("429 Rate limit exceeded")

			// captureException is called, but PostHogTelemetryClient filters out 429 errors internally
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "429 Rate limit exceeded: free-models-per-day",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
				}),
			)
		})

		it("passes SDK exceptions containing 'rate limit' to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Request failed due to rate limit")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("rate limit")

			// captureException is called, but PostHogTelemetryClient filters out rate limit errors internally
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Request failed due to rate limit",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
				}),
			)
		})

		it("passes 429 rate limit errors from response to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockError = {
				error: {
					message: "Rate limit exceeded",
					code: 429,
				},
			}

			const mockCreate = vitest.fn().mockResolvedValue(mockError)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow(
				"OpenRouter API Error 429: Rate limit exceeded",
			)

			// captureException is called, but PostHogTelemetryClient filters out 429 errors internally
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Rate limit exceeded",
					provider: "OpenRouter",
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
					errorCode: 429,
					status: 429,
				}),
			)
		})
	})

	// A rejected create in the OpenRouter shape: telemetry gets the upstream provider's own
	// message from metadata.raw, the code, and the operation of the path that failed.
	describe("a rejected request in the OpenRouter error shape", () => {
		it.each([
			["createMessage", (handler: OpenRouterHandler) => handler.createMessage("test", []).next()],
			["completePrompt", (handler: OpenRouterHandler) => handler.completePrompt("test prompt")],
		])("%s reports the upstream message with its code", async (operation, call) => {
			const handler = new OpenRouterHandler(mockOptions)
			const raw = JSON.stringify({ error: { message: "upstream says no" } })
			const error = { error: { message: "Provider returned error", code: 400, metadata: { raw } } }
			;(OpenAI as any).prototype.chat = {
				completions: { create: vitest.fn().mockRejectedValue(error) },
			} as any

			await expect(call(handler)).rejects.toBeDefined()

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({ message: "upstream says no", operation, errorCode: 400, status: 400 }),
			)
		})
	})

	// DEF-C45: an error that OpenRouter sends inside the stream (or in place of a completion)
	// carries its HTTP status in `code`. The retry loop, the chat error row and the
	// background-model fallback read `.status`, so the thrown error must carry it there.
	describe("errors sent in the stream keep their HTTP status", () => {
		function streamYielding(chunk: unknown) {
			const mockCreate = vitest.fn().mockResolvedValue({
				async *[Symbol.asyncIterator]() {
					yield chunk
				},
			})
			;(OpenAI as any).prototype.chat = { completions: { create: mockCreate } } as any
		}

		it.each([429, 502, 503])("createMessage: code %i becomes status, message unchanged", async (code) => {
			const handler = new OpenRouterHandler(mockOptions)
			streamYielding({ error: { message: "Upstream failed", code } })

			const error: any = await handler
				.createMessage("test", [])
				.next()
				.catch((e) => e)

			expect(error).toBeInstanceOf(Error)
			expect(error.message).toBe(`OpenRouter API Error ${code}: Upstream failed`)
			expect(error.status).toBe(code)
			expect(isRetryableApiError(error)).toBe(true)
		})

		it("completePrompt: code 429 in place of a completion becomes status", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockCreate = vitest.fn().mockResolvedValue({ error: { message: "Rate limit exceeded", code: 429 } })
			;(OpenAI as any).prototype.chat = { completions: { create: mockCreate } } as any

			const error: any = await handler.completePrompt("test prompt").catch((e) => e)

			expect(error.message).toBe("OpenRouter API Error 429: Rate limit exceeded")
			expect(error.status).toBe(429)
		})

		it("a code that is not an HTTP status sets no status", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			streamYielding({ error: { message: "Something broke", code: "server_error" } })

			const error: any = await handler
				.createMessage("test", [])
				.next()
				.catch((e) => e)

			expect(error.message).toBe("OpenRouter API Error server_error: Something broke")
			expect(error.status).toBeUndefined()
		})

		it("clears previous turn reasoning details when the next turn fails", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockCreate = vitest
				.fn()
				.mockResolvedValueOnce({
					async *[Symbol.asyncIterator]() {
						yield {
							choices: [
								{
									delta: {
										content: "ok",
										reasoning_details: [
											{ type: "reasoning.text", text: "turn 1 thought", index: 0 },
										],
									},
								},
							],
						}
					},
				})
				.mockRejectedValueOnce(new Error("boom"))
			;(OpenAI as any).prototype.chat = { completions: { create: mockCreate } } as any

			for await (const _chunk of handler.createMessage("sys", [])) {
				// drain turn 1
			}
			expect(handler.getReasoningDetails()).toHaveLength(1)

			await expect(handler.createMessage("sys", []).next()).rejects.toThrow("boom")
			expect(handler.getReasoningDetails()).toBeUndefined()
		})
	})
})
