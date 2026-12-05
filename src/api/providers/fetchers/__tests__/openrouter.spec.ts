// npx vitest run api/providers/fetchers/__tests__/openrouter.spec.ts

import * as path from "path"

import nock from "nock"

import { getOpenRouterModelEndpoints, getOpenRouterModels, parseOpenRouterModel } from "../openrouter"

const nockBack = nock.back
nockBack.fixtures = path.join(__dirname, "fixtures")
nockBack.setMode("lockdown")

describe("OpenRouter API", () => {
	describe("getOpenRouterModels", () => {
		it("fetches models and validates schema", async () => {
			const { nockDone } = await nockBack("openrouter-models.json")

			const models = await getOpenRouterModels()

			expect(models["anthropic/claude-sonnet-4"]).toEqual({
				maxTokens: 64000,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: expect.any(String),
				supportsReasoningEffort: true,
				supportedParameters: ["max_tokens", "temperature", "reasoning", "include_reasoning"],
			})

			expect(models["google/gemini-2.5-flash-preview-05-20"].maxTokens).toEqual(65535)
			// Served only on /api/v1/batches, which the handler does not call.
			expect(models).not.toHaveProperty(["anthropic/claude-sonnet-4:batch"])

			nockDone()
		})

		it("lists models from a gateway that omits the endpoints field", async () => {
			nockBack.setMode("wild")
			nock("https://gateway.example")
				.get("/v1/models")
				.reply(200, {
					data: [{ id: "acme/coder", name: "Coder", context_length: 128000 }],
				})

			const models = await getOpenRouterModels({ openRouterBaseUrl: "https://gateway.example/v1" })

			expect(Object.keys(models)).toEqual(["acme/coder"])
			nockBack.setMode("lockdown")
		})
	})

	describe("getOpenRouterModelEndpoints", () => {
		it("fetches model endpoints and validates schema", async () => {
			const mockEndpointsResponse = {
				data: {
					data: {
						id: "google/gemini-2.5-pro-preview",
						name: "Gemini 2.5 Pro Preview",
						architecture: {
							input_modalities: ["text", "image"],
							output_modalities: ["text"],
						},
						endpoints: [
							{
								provider_name: "Google Vertex",
								tag: "google-vertex",
								context_length: 1048576,
								max_completion_tokens: 65535,
								pricing: {
									prompt: "0.00000125",
									completion: "0.00001",
									input_cache_write: "0.000001625",
									input_cache_read: "0.00000031",
								},
							},
							{
								provider_name: "Google AI Studio",
								tag: "google-ai-studio",
								context_length: 1048576,
								max_completion_tokens: 65536,
								pricing: {
									prompt: "0.00000125",
									completion: "0.00001",
									input_cache_write: "0.000001625",
									input_cache_read: "0.00000031",
								},
							},
						],
					},
				},
			}

			// Mock cached parent model data
			const mockCachedModels = {
				"google/gemini-2.5-pro-preview": {
					maxTokens: 65536,
					contextWindow: 1048576,
					supportsImages: true,
					supportsPromptCache: true,
					supportsReasoningBudget: true,
					inputPrice: 1.25,
					outputPrice: 10,
					cacheWritesPrice: 1.625,
					cacheReadsPrice: 0.31,
					supportsReasoningEffort: true,
					// Tool support is handled via metadata/tools at request time.
					supportedParameters: ["max_tokens", "temperature", "reasoning"],
				},
			} as Record<string, any>

			const axios = await import("axios")
			const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue(mockEndpointsResponse)

			const endpoints = await getOpenRouterModelEndpoints("google/gemini-2.5-pro-preview")

			// Simulate what modelEndpointCache does - copy capabilities from parent
			const parentModel = mockCachedModels["google/gemini-2.5-pro-preview"]
			if (parentModel) {
				for (const key of Object.keys(endpoints)) {
					endpoints[key].supportsReasoningEffort = parentModel.supportsReasoningEffort
					endpoints[key].supportedParameters = parentModel.supportedParameters
				}
			}

			expect(endpoints).toEqual({
				"google-vertex": {
					maxTokens: 65535,
					contextWindow: 1048576,
					supportsImages: true,
					supportsPromptCache: true,
					supportsReasoningBudget: true,
					inputPrice: 1.25,
					outputPrice: 10,
					cacheWritesPrice: 1.625,
					cacheReadsPrice: 0.31,
					description: undefined,
					supportsReasoningEffort: true,
					supportedParameters: ["max_tokens", "temperature", "reasoning"],
				},
				"google-ai-studio": {
					maxTokens: 65536,
					contextWindow: 1048576,
					supportsImages: true,
					supportsPromptCache: true,
					supportsReasoningBudget: true,
					inputPrice: 1.25,
					outputPrice: 10,
					cacheWritesPrice: 1.625,
					cacheReadsPrice: 0.31,
					description: undefined,
					supportsReasoningEffort: true,
					supportedParameters: ["max_tokens", "temperature", "reasoning"],
				},
			})

			getSpy.mockRestore()
		})

		it("copies model-level capabilities from parent model to endpoint models", async () => {
			const mockEndpointsResponse = {
				data: {
					data: {
						id: "anthropic/claude-opus-4.1",
						name: "Claude Opus 4.1",
						description: "Latest Claude model",
						architecture: {
							input_modalities: ["text", "image"],
							output_modalities: ["text"],
						},
						endpoints: [
							{
								provider_name: "Anthropic",
								name: "Claude Opus 4.1",
								context_length: 200000,
								max_completion_tokens: 8192,
								pricing: {
									prompt: "0.000015",
									completion: "0.000075",
									input_cache_write: "0.00001875",
									input_cache_read: "0.0000015",
								},
							},
						],
					},
				},
			}

			// Mock cached parent model capabilities
			const mockCachedModels = {
				"anthropic/claude-opus-4.1": {
					maxTokens: 8192,
					contextWindow: 200000,
					supportsImages: true,
					supportsPromptCache: true,
					supportsReasoningBudget: true,
					inputPrice: 15,
					outputPrice: 75,
					cacheWritesPrice: 18.75,
					cacheReadsPrice: 1.5,
					supportsReasoningEffort: true,
					// Tool support is handled via metadata/tools at request time.
					supportedParameters: ["max_tokens", "temperature", "reasoning"],
				},
			} as Record<string, any>

			const axios = await import("axios")
			const getSpy = vi.spyOn(axios.default, "get").mockResolvedValue(mockEndpointsResponse)

			const endpoints = await getOpenRouterModelEndpoints("anthropic/claude-opus-4.1")

			// Simulate what modelEndpointCache does - copy capabilities from parent
			const parentModel = mockCachedModels["anthropic/claude-opus-4.1"]
			if (parentModel) {
				for (const key of Object.keys(endpoints)) {
					endpoints[key].supportsReasoningEffort = parentModel.supportsReasoningEffort
					endpoints[key].supportedParameters = parentModel.supportedParameters
				}
			}

			expect(endpoints["Anthropic"]).toEqual({
				maxTokens: 8192,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 15,
				outputPrice: 75,
				cacheWritesPrice: 18.75,
				cacheReadsPrice: 1.5,
				description: undefined,
				supportsReasoningBudget: true,
				supportsReasoningEffort: true,
				supportedParameters: ["max_tokens", "temperature", "reasoning"],
			})

			getSpy.mockRestore()
		})
	})

	describe("parseOpenRouterModel", () => {
		it("sets claude-fable-5 model to Anthropic max tokens and omits temperature", () => {
			const mockModel = {
				name: "Claude Fable 5",
				description: "Test model",
				context_length: 1000000,
				max_completion_tokens: 128000,
				pricing: {
					prompt: "0.00001",
					completion: "0.00005",
				},
			}

			const result = parseOpenRouterModel({
				id: "anthropic/claude-fable-5",
				model: mockModel,
				inputModality: ["text", "image"],
				outputModality: ["text"],
				maxTokens: 128000,
				supportedParameters: ["reasoning", "include_reasoning"],
			})

			expect(result.maxTokens).toBe(128000)
			expect(result.contextWindow).toBe(1000000)
			expect(result.supportsTemperature).toBe(false)
			expect(result.supportsReasoningBudget).toBe(true)
			expect(result.supportsReasoningBinary).toBe(true)
			expect(result.reasoningEffort).toBe("high")
		})

		it.each([
			"anthropic/claude-opus-4.7",
			"anthropic/claude-opus-4.8",
			"anthropic/claude-sonnet-5.5",
			"anthropic/claude-sonnet-5",
			"anthropic/claude-opus-5",
			"anthropic/claude-opus-5.5",
			"anthropic/claude-fable-5.2",
			"anthropic/claude-fable-5.1",
			"anthropic/claude-haiku-5.5",
			"~anthropic/claude-opus-latest",
			"~anthropic/claude-sonnet-latest",
			"~anthropic/claude-fable-latest",
			"~anthropic/claude-haiku-latest",
		])("applies the adaptive-thinking configuration to %s", (id) => {
			const result = parseOpenRouterModel({
				id,
				model: {
					name: id,
					description: "Test model",
					context_length: 1000000,
					max_completion_tokens: 128000,
					pricing: { prompt: "0.000004", completion: "0.00002" },
				},
				inputModality: ["text", "image"],
				outputModality: ["text"],
				maxTokens: 64000,
				supportedParameters: ["reasoning", "include_reasoning"],
			})

			expect(result.maxTokens).toBe(128000)
			expect(result.supportsTemperature).toBe(false)
			expect(result.supportsReasoningBudget).toBe(true)
			expect(result.supportsReasoningBinary).toBe(true)
			expect(result.effortRequiresReasoning).toBe(true)
			expect(result.supportsReasoningEffort).toEqual(["low", "medium", "high", "xhigh", "max"])
		})

		const gpt6 = (id: string) =>
			parseOpenRouterModel({
				id,
				model: {
					name: id,
					description: "Test model",
					context_length: 1050000,
					max_completion_tokens: 128000,
					pricing: { prompt: "0.00001", completion: "0.00005" },
				},
				inputModality: ["text", "image"],
				outputModality: ["text"],
				maxTokens: 128000,
				supportedParameters: ["reasoning", "include_reasoning", "tools"],
			})

		it.each(["openai/gpt-6-astra", "openai/gpt-6-astra-pro", "openai/gpt-6.2-sol", "openai/gpt-6.1-sol"])(
			"requires a reasoning effort for %s",
			(id) => {
				const result = gpt6(id)

				expect(result.supportsReasoningEffort).toEqual(["low", "medium", "high", "xhigh", "max"])
				expect(result.requiredReasoningEffort).toBe(true)
				expect(result.reasoningEffort).toBe("medium")
				expect(result.supportsTemperature).toBe(false)
			},
		)

		// GPT-6 Sol accepts the `none` effort, so it keeps the effort OpenRouter's parameters give it.
		it("does not require a reasoning effort for openai/gpt-6-sol", () => {
			const result = gpt6("openai/gpt-6-sol")

			expect(result.supportsReasoningEffort).toBe(true)
			expect(result.requiredReasoningEffort).toBeUndefined()
		})

		it("sets horizon-alpha model to 32k max tokens", () => {
			const mockModel = {
				name: "Horizon Alpha",
				description: "Test model",
				context_length: 128000,
				max_completion_tokens: 128000,
				pricing: {
					prompt: "0.000003",
					completion: "0.000015",
				},
			}

			const result = parseOpenRouterModel({
				id: "openrouter/horizon-alpha",
				model: mockModel,
				inputModality: ["text"],
				outputModality: ["text"],
				maxTokens: 128000,
			})

			expect(result.maxTokens).toBe(32768)
			expect(result.contextWindow).toBe(128000)
		})

		it("sets horizon-beta model to 32k max tokens", () => {
			const mockModel = {
				name: "Horizon Beta",
				description: "Test model",
				context_length: 128000,
				max_completion_tokens: 128000,
				pricing: {
					prompt: "0.000003",
					completion: "0.000015",
				},
			}

			const result = parseOpenRouterModel({
				id: "openrouter/horizon-beta",
				model: mockModel,
				inputModality: ["text"],
				outputModality: ["text"],
				maxTokens: 128000,
			})

			expect(result.maxTokens).toBe(32768)
			expect(result.contextWindow).toBe(128000)
		})

		it("does not override max tokens for other models", () => {
			const mockModel = {
				name: "Other Model",
				description: "Test model",
				context_length: 128000,
				max_completion_tokens: 64000,
				pricing: {
					prompt: "0.000003",
					completion: "0.000015",
				},
			}

			const result = parseOpenRouterModel({
				id: "openrouter/other-model",
				model: mockModel,
				inputModality: ["text"],
				outputModality: ["text"],
				maxTokens: 64000,
			})

			expect(result.maxTokens).toBe(64000)
			expect(result.contextWindow).toBe(128000)
		})

		it("filters out models that output images", () => {
			const mockImageModel = {
				name: "Image Model",
				description: "Test image output model",
				context_length: 128000,
				max_completion_tokens: 64000,
				pricing: {
					prompt: "0.000003",
					completion: "0.000015",
				},
			}

			const mockTextModel = {
				name: "Text Model",
				description: "Test text generation model",
				context_length: 128000,
				max_completion_tokens: 64000,
				pricing: {
					prompt: "0.000003",
					completion: "0.000015",
				},
			}

			// Model with image output should be filtered out - we only test parseOpenRouterModel
			// since the filtering happens in getOpenRouterModels/getOpenRouterModelEndpoints
			const textResult = parseOpenRouterModel({
				id: "test/text-model",
				model: mockTextModel,
				inputModality: ["text"],
				outputModality: ["text"],
				maxTokens: 64000,
			})

			const imageResult = parseOpenRouterModel({
				id: "test/image-model",
				model: mockImageModel,
				inputModality: ["text"],
				outputModality: ["image"],
				maxTokens: 64000,
			})

			// Both should parse successfully (filtering happens at a higher level)
			expect(textResult.maxTokens).toBe(64000)
			expect(imageResult.maxTokens).toBe(64000)
		})

		it("treats supportedParameters containing tools as allowed", () => {
			const mockModel = {
				name: "Tools Model",
				description: "Model with native tool support",
				context_length: 128000,
				max_completion_tokens: 8192,
				pricing: {
					prompt: "0.000003",
					completion: "0.000015",
				},
			}

			const resultWithTools = parseOpenRouterModel({
				id: "test/tools-model",
				model: mockModel,
				inputModality: ["text"],
				outputModality: ["text"],
				maxTokens: 8192,
				supportedParameters: ["tools", "max_tokens", "temperature"],
			})

			expect(resultWithTools.supportedParameters).toContain("max_tokens")
		})

		it("treats supportedParameters without tools as allowed", () => {
			const mockModel = {
				name: "No Tools Model",
				description: "Model without native tool support",
				context_length: 128000,
				max_completion_tokens: 8192,
				pricing: {
					prompt: "0.000003",
					completion: "0.000015",
				},
			}

			const resultWithoutTools = parseOpenRouterModel({
				id: "test/no-tools-model",
				model: mockModel,
				inputModality: ["text"],
				outputModality: ["text"],
				maxTokens: 8192,
				supportedParameters: ["max_tokens", "temperature"],
			})

			expect(resultWithoutTools.supportedParameters).toContain("max_tokens")
		})
	})
})
