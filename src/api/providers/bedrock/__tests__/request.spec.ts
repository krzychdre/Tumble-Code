// cd src && ./node_modules/.bin/vitest run api/providers/bedrock/__tests__/request.spec.ts

// Unit tests of the pure Bedrock request builders split out of AwsBedrockHandler.createMessage
// (API-18). The end-to-end payloads are pinned in bedrock-characterization.spec.ts.

vi.mock("../../../../utils/logging", () => ({
	logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}))

import type { Anthropic } from "@anthropic-ai/sdk"
import { BedrockRuntimeClient, ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime"
import type { ModelInfo, ProviderSettings } from "@tumble-code/types"

import {
	buildAnthropicBetas,
	buildConversationId,
	buildConverseStreamPayload,
	buildInferenceConfig,
	buildThinkingFields,
	convertToolChoiceForBedrock,
	convertToolsForBedrock,
	convertToConverseMessages,
	resolveServiceTier,
	supportsAwsPromptCache,
} from "../request"

const info: ModelInfo = {
	maxTokens: 8192,
	contextWindow: 200_000,
	supportsPromptCache: true,
	supportsReasoningBudget: true,
}

describe("bedrock request builders", () => {
	describe("buildConversationId", () => {
		it("uses the first message role and the first 20 characters of string content", () => {
			expect(buildConversationId([{ role: "user", content: "Hello world, this is long" }])).toBe(
				"conv_user_Hello world, this is",
			)
		})

		it("marks block content as complex and falls back for an empty conversation", () => {
			const blocks: Anthropic.Messages.MessageParam[] = [{ role: "user", content: [{ type: "text", text: "x" }] }]
			expect(buildConversationId(blocks)).toBe("conv_user_complex_content")
			expect(buildConversationId([])).toBe("default_conversation")
		})
	})

	describe("buildInferenceConfig", () => {
		it("prefers the resolved maxTokens and temperature", () => {
			expect(
				buildInferenceConfig(
					{ info, maxTokens: 4000, temperature: 0.5 },
					{ isAdaptiveThinkingModel: false },
					0.3,
				),
			).toEqual({ maxTokens: 4000, temperature: 0.5 })
		})

		it("falls back to the model info and the settings temperature", () => {
			expect(buildInferenceConfig({ info }, { isAdaptiveThinkingModel: false }, 0.3)).toEqual({
				maxTokens: 8192,
				temperature: 0.3,
			})
		})

		it.each([
			["adaptive-thinking models", info, true],
			["models that reject temperature", { ...info, supportsTemperature: false }, false],
		])("omits temperature for %s", (_label, modelInfo, isAdaptiveThinkingModel) => {
			expect(buildInferenceConfig({ info: modelInfo, temperature: 1 }, { isAdaptiveThinkingModel }, 0.3)).toEqual(
				{
					maxTokens: 8192,
				},
			)
		})
	})

	describe("buildThinkingFields", () => {
		const model = { id: "anthropic.claude-sonnet-4-6", info }

		it("returns undefined when thinking is not requested", () => {
			expect(buildThinkingFields({ model, settings: {}, isAdaptiveThinkingModel: false })).toBeUndefined()
		})

		it("uses the metadata budget, then the model budget, then 4096", () => {
			const explicit = { enabled: true, maxThinkingTokens: 2048 }
			expect(
				buildThinkingFields({ model, settings: {}, thinking: explicit, isAdaptiveThinkingModel: false }),
			).toEqual({ thinking: { type: "enabled", budget_tokens: 2048 } })
			expect(
				buildThinkingFields({
					model: { ...model, reasoningBudget: 3000 },
					settings: {},
					thinking: { enabled: true },
					isAdaptiveThinkingModel: false,
				}),
			).toEqual({ thinking: { type: "enabled", budget_tokens: 3000 } })
			expect(
				buildThinkingFields({
					model,
					settings: {},
					thinking: { enabled: true },
					isAdaptiveThinkingModel: false,
				}),
			).toEqual({ thinking: { type: "enabled", budget_tokens: 4096 } })
		})

		it("uses adaptive thinking and leaves effort to the model default when none is chosen", () => {
			expect(
				buildThinkingFields({
					model,
					settings: {},
					thinking: { enabled: true },
					isAdaptiveThinkingModel: true,
				}),
			).toEqual({ thinking: { type: "adaptive", display: "summarized" } })
		})

		describe("chosen effort level", () => {
			const adaptiveInfo: ModelInfo = {
				...info,
				supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
			}
			const adaptiveModel = { id: "anthropic.claude-opus-4-8", info: adaptiveInfo }

			it("sends the chosen level on adaptive models", () => {
				expect(
					buildThinkingFields({
						model: adaptiveModel,
						settings: { reasoningEffort: "medium" },
						thinking: { enabled: true },
						isAdaptiveThinkingModel: true,
					}),
				).toEqual({
					thinking: { type: "adaptive", display: "summarized" },
					output_config: { effort: "medium" },
				})
			})

			it("omits effort when the stored level is not offered", () => {
				expect(
					buildThinkingFields({
						model: adaptiveModel,
						settings: { reasoningEffort: "minimal" },
						thinking: { enabled: true },
						isAdaptiveThinkingModel: true,
					}),
				).toEqual({ thinking: { type: "adaptive", display: "summarized" } })
			})

			it("is sent alone when thinking is off", () => {
				expect(
					buildThinkingFields({
						model: adaptiveModel,
						settings: { enableReasoningEffort: false, reasoningEffort: "low" },
						isAdaptiveThinkingModel: true,
					}),
				).toEqual({ output_config: { effort: "low" } })
			})

			it("is sent next to budget thinking", () => {
				expect(
					buildThinkingFields({
						model: {
							...model,
							info: { ...info, supportsReasoningEffort: ["low", "medium", "high", "max"] },
						},
						settings: { reasoningEffort: "max" },
						thinking: { enabled: true, maxThinkingTokens: 2048 },
						isAdaptiveThinkingModel: false,
					}),
				).toEqual({ thinking: { type: "enabled", budget_tokens: 2048 }, output_config: { effort: "max" } })
			})

			it("is never sent to a model without effort levels", () => {
				expect(
					buildThinkingFields({
						model,
						settings: { reasoningEffort: "high" },
						isAdaptiveThinkingModel: false,
					}),
				).toBeUndefined()
			})
		})

		it("ignores the request when the model has no reasoning budget support", () => {
			expect(
				buildThinkingFields({
					model: { ...model, info: { ...info, supportsReasoningBudget: false } },
					settings: {},
					thinking: { enabled: true },
					isAdaptiveThinkingModel: false,
				}),
			).toBeUndefined()
		})
	})

	describe("betas and service tier", () => {
		it("adds the fine-grained tool streaming beta for Claude only", () => {
			expect(buildAnthropicBetas("anthropic.claude-sonnet-4-6")).toEqual([
				"fine-grained-tool-streaming-2025-05-14",
			])
			expect(buildAnthropicBetas("meta.llama3-1-70b-instruct-v1:0")).toEqual([])
		})

		it("keeps the service tier only for supported models", () => {
			expect(resolveServiceTier("amazon.nova-pro-v1:0", "FLEX")).toBe("FLEX")
			expect(resolveServiceTier("anthropic.claude-sonnet-4-6", "FLEX")).toBeFalsy()
			expect(resolveServiceTier("amazon.nova-pro-v1:0", undefined)).toBeFalsy()
		})
	})

	describe("tools", () => {
		it("converts function tools and normalizes nullable types", () => {
			expect(
				convertToolsForBedrock([
					{
						type: "function",
						function: {
							name: "run",
							description: "Run",
							parameters: { type: "object", properties: { cwd: { type: ["string", "null"] } } },
						},
					},
				]),
			).toEqual([
				{
					toolSpec: {
						name: "run",
						description: "Run",
						inputSchema: {
							json: {
								type: "object",
								properties: { cwd: { anyOf: [{ type: "string" }, { type: "null" }] } },
								additionalProperties: false,
							},
						},
					},
				},
			])
		})

		it("maps tool_choice", () => {
			expect(convertToolChoiceForBedrock(undefined)).toEqual({ auto: {} })
			expect(convertToolChoiceForBedrock("none")).toBeUndefined()
			expect(convertToolChoiceForBedrock("required")).toEqual({ any: {} })
			expect(convertToolChoiceForBedrock({ type: "function", function: { name: "x" } })).toEqual({
				tool: { name: "x" },
			})
		})
	})

	describe("prompt cache", () => {
		it("detects prompt cache support from supportsPromptCache and cachableFields", () => {
			expect(
				supportsAwsPromptCache({ id: "m", info: { ...info, cachableFields: ["system"] } as ModelInfo }),
			).toBe(true)
			expect(supportsAwsPromptCache({ id: "m", info })).toBeFalsy()
		})

		it("returns plain messages without cache points when caching is off", () => {
			const result = convertToConverseMessages({
				messages: [{ role: "user", content: "hi" }],
				systemPrompt: "sys",
				usePromptCache: false,
				modelInfo: info,
			})
			expect(result).toEqual({
				system: [{ text: "sys" }],
				messages: [{ role: "user", content: [{ text: "hi" }] }],
				placements: undefined,
			})
		})

		it("adds cache points and reports the placements when caching is on", () => {
			const long = "lorem ipsum dolor sit amet ".repeat(400)
			const result = convertToConverseMessages({
				messages: [
					{ role: "user", content: long },
					{ role: "assistant", content: long },
					{ role: "user", content: long },
				],
				systemPrompt: long,
				usePromptCache: true,
				modelInfo: {
					...info,
					minTokensPerCachePoint: 1024,
					maxCachePoints: 4,
					cachableFields: ["system", "messages"],
				} as ModelInfo,
			})
			expect(result.system.at(-1)).toEqual({ cachePoint: { type: "default" } })
			expect(result.placements?.length).toBeGreaterThan(0)
			const placement = result.placements![0]
			expect(result.messages[placement.index].content?.at(-1)).toEqual({ cachePoint: { type: "default" } })
		})
	})

	describe("buildConverseStreamPayload", () => {
		it("assembles the payload with thinking, betas, tools and service tier", () => {
			const settings: ProviderSettings = { awsBedrockServiceTier: "PRIORITY", modelTemperature: 0.3 }
			const payload = buildConverseStreamPayload({
				model: { id: "us.anthropic.claude-sonnet-4-6", info },
				baseModelId: "anthropic.claude-sonnet-4-6",
				isAdaptiveThinkingModel: false,
				settings,
				formatted: { system: [{ text: "sys" }], messages: [] },
				thinking: { enabled: true, maxThinkingTokens: 1024 },
				toolConfig: { tools: [], toolChoice: { auto: {} } },
			})
			expect(payload).toEqual({
				modelId: "us.anthropic.claude-sonnet-4-6",
				messages: [],
				system: [{ text: "sys" }],
				inferenceConfig: { maxTokens: 8192, temperature: 0.3 },
				additionalModelRequestFields: {
					thinking: { type: "enabled", budget_tokens: 1024 },
					anthropic_beta: ["fine-grained-tool-streaming-2025-05-14"],
				},
				anthropic_version: "bedrock-2023-05-31",
				toolConfig: { tools: [], toolChoice: { auto: {} } },
			})
		})

		// The real SDK serializes only the members it models, so this pins what reaches the HTTP body.
		it.each([
			["STANDARD", "default"],
			["FLEX", "flex"],
			["PRIORITY", "priority"],
		] as const)("sends the %s service tier as serviceTier.type %s over the wire", async (tier, type) => {
			let body: unknown
			const client = new BedrockRuntimeClient({
				region: "us-east-1",
				credentials: { accessKeyId: "a", secretAccessKey: "b" },
				requestHandler: {
					handle: async (request: { body: Uint8Array | string }) => {
						body = JSON.parse(
							typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body),
						)
						throw new Error("captured")
					},
				},
			})
			const payload = buildConverseStreamPayload({
				model: { id: "amazon.nova-pro-v1:0", info: { ...info, supportsReasoningBudget: false } },
				baseModelId: "amazon.nova-pro-v1:0",
				isAdaptiveThinkingModel: false,
				settings: { awsBedrockServiceTier: tier, modelTemperature: 0.3 },
				formatted: { system: [{ text: "sys" }], messages: [{ role: "user", content: [{ text: "hi" }] }] },
				toolConfig: { tools: [], toolChoice: { auto: {} } },
			})

			await expect(client.send(new ConverseStreamCommand(payload))).rejects.toThrow("captured")
			expect(body).toMatchObject({ serviceTier: { type } })
		})

		it("sends an effort level without thinking and without anthropic_version", () => {
			const payload = buildConverseStreamPayload({
				model: {
					id: "anthropic.claude-opus-5-5",
					info: { ...info, supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"] },
				},
				baseModelId: "anthropic.claude-opus-5-5",
				isAdaptiveThinkingModel: true,
				settings: { enableReasoningEffort: false, reasoningEffort: "high" },
				formatted: { system: [{ text: "sys" }], messages: [] },
				toolConfig: { tools: [], toolChoice: { auto: {} } },
			})
			expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "high" })
			expect(payload.additionalModelRequestFields?.thinking).toBeUndefined()
			expect(payload).not.toHaveProperty("anthropic_version")
		})
	})
})
