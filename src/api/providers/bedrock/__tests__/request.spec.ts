// cd src && ./node_modules/.bin/vitest run api/providers/bedrock/__tests__/request.spec.ts

// Unit tests of the pure Bedrock request builders split out of AwsBedrockHandler.createMessage
// (API-18). The end-to-end payloads are pinned in bedrock-characterization.spec.ts.

vi.mock("../../../../utils/logging", () => ({
	logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}))

import type { Anthropic } from "@anthropic-ai/sdk"
import { BedrockRuntimeClient, ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime"
import { type ModelInfo, type ProviderSettings, bedrockModels } from "@tumble-code/types"

import {
	buildAnthropicBetas,
	buildConversationId,
	buildConverseStreamPayload,
	buildInferenceConfig,
	buildReasoning,
	convertToolChoiceForBedrock,
	convertToolsForBedrock,
	convertToConverseMessages,
	resolveServiceTier,
	supportsAwsPromptCache,
} from "../request"

const KEEP_ALL = { omitTemperature: false, omitMaxTokens: false }

function payloadFor(options: Omit<Parameters<typeof buildConverseStreamPayload>[0], "reasoning">) {
	return buildConverseStreamPayload({
		...options,
		reasoning: buildReasoning(options.model, options.baseModelId, options.settings),
	})
}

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

		it("hashes block content so distinct conversations do not collide, and falls back for an empty conversation", () => {
			const blocksA: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: [{ type: "text", text: "alpha" }] },
			]
			const blocksB: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: [{ type: "text", text: "beta" }] },
			]
			const idA = buildConversationId(blocksA)
			const idB = buildConversationId(blocksB)
			expect(idA).toMatch(/^conv_user_alpha_[a-f0-9]{12}$/)
			expect(idB).toMatch(/^conv_user_beta_[a-f0-9]{12}$/)
			expect(idA).not.toBe(idB)
			expect(buildConversationId([])).toBe("default_conversation")
		})
	})

	describe("buildInferenceConfig", () => {
		it("prefers the resolved maxTokens and temperature", () => {
			expect(buildInferenceConfig({ info, maxTokens: 4000, temperature: 0.5 }, KEEP_ALL, 0.3)).toEqual({
				maxTokens: 4000,
				temperature: 0.5,
			})
		})

		it("falls back to the model info and the settings temperature", () => {
			expect(buildInferenceConfig({ info }, KEEP_ALL, 0.3)).toEqual({
				maxTokens: 8192,
				temperature: 0.3,
			})
		})

		it.each([
			[
				"what the reasoning rules out",
				info,
				{ omitTemperature: true, omitMaxTokens: false },
				{ maxTokens: 8192 },
			],
			["models that reject temperature", { ...info, supportsTemperature: false }, KEEP_ALL, { maxTokens: 8192 }],
			["no max tokens", info, { omitTemperature: true, omitMaxTokens: true }, {}],
		])("omits %s", (_label, modelInfo, reasoning, expected) => {
			expect(buildInferenceConfig({ info: modelInfo, temperature: 1 }, reasoning, 0.3)).toEqual(expected)
		})
	})

	describe("buildReasoning", () => {
		// What each Claude model sends is pinned on getClaudeThinking (reasoning.spec.ts); this pins the Converse fields.
		const opus48 = { id: "anthropic.claude-opus-4-8", info: bedrockModels["anthropic.claude-opus-4-8"] }
		const listed = (id: keyof typeof bedrockModels) => ({ id: `us.${id}`, info: bedrockModels[id] })

		it("returns no fields for Claude without thinking or effort", () => {
			expect(buildReasoning(opus48, opus48.id, {})).toEqual({ fields: undefined, ...KEEP_ALL })
		})

		it("puts Claude's thinking and effort into additionalModelRequestFields", () => {
			expect(
				buildReasoning(opus48, opus48.id, { enableReasoningEffort: true, reasoningEffort: "xhigh" }),
			).toEqual({
				fields: { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "xhigh" } },
				omitTemperature: true,
				omitMaxTokens: false,
			})
			expect(buildReasoning(opus48, opus48.id, { reasoningEffort: "low" }).fields).toEqual({
				output_config: { effort: "low" },
			})
		})

		it.each([
			["amazon.nova-2-lite-v1:0", "low", { reasoningConfig: { type: "enabled", maxReasoningEffort: "low" } }],
			["openai.gpt-oss-120b-1:0", "high", { reasoning_effort: "high" }],
			["zai.glm-5.4", "max", { reasoning_effort: "max" }],
			["xai.grok-4.7", "xhigh", { reasoning_effort: "xhigh" }],
		] as const)("sends %s the chosen level %s", (id, reasoningEffort, fields) => {
			expect(buildReasoning(listed(id), id, { reasoningEffort })).toEqual({ fields, ...KEEP_ALL })
		})

		it("sends Nova 2 Lite's high level without temperature and max tokens", () => {
			const id = "amazon.nova-2-lite-v1:0"
			expect(buildReasoning(listed(id), id, { reasoningEffort: "high" })).toEqual({
				fields: { reasoningConfig: { type: "enabled", maxReasoningEffort: "high" } },
				omitTemperature: true,
				omitMaxTokens: true,
			})
		})

		// Unset leaves the model's default (GPT-OSS medium, GLM 5.4 max, Grok 4.7 high, Nova 2 Lite off) to the model.
		it.each([
			["openai.gpt-oss-20b-1:0", undefined],
			["zai.glm-5.4", undefined],
			["xai.grok-4.7", undefined],
			["amazon.nova-2-lite-v1:0", "disable"],
			["openai.gpt-oss-20b-1:0", "xhigh"],
		] as const)("sends %s nothing for the level %s", (id, reasoningEffort) => {
			expect(buildReasoning(listed(id), id, { reasoningEffort })).toEqual({ fields: undefined, ...KEEP_ALL })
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
		it("assembles the payload with thinking, betas, omits empty toolConfig and excludes top-level anthropic_version", () => {
			const settings: ProviderSettings = {
				awsBedrockServiceTier: "PRIORITY",
				modelTemperature: 0.3,
				enableReasoningEffort: true,
			}
			const payload = payloadFor({
				model: { id: "us.anthropic.claude-sonnet-4-5", info, reasoningBudget: 1024 },
				baseModelId: "anthropic.claude-sonnet-4-5",
				settings,
				formatted: { system: [{ text: "sys" }], messages: [] },
				toolConfig: { tools: [], toolChoice: { auto: {} } },
			})
			expect(payload).toEqual({
				modelId: "us.anthropic.claude-sonnet-4-5",
				messages: [],
				system: [{ text: "sys" }],
				inferenceConfig: { maxTokens: 8192 },
				additionalModelRequestFields: {
					thinking: { type: "enabled", budget_tokens: 1024 },
					anthropic_beta: ["fine-grained-tool-streaming-2025-05-14"],
				},
			})
			expect(payload).not.toHaveProperty("anthropic_version")
			expect(payload).not.toHaveProperty("toolConfig")
		})

		it("sends Opus 4.6 adaptive thinking without temperature, and keeps temperature with thinking off", () => {
			const opus46 = { id: "anthropic.claude-opus-4-6-v1", info: bedrockModels["anthropic.claude-opus-4-6-v1"] }
			const payload = (enableReasoningEffort: boolean) =>
				payloadFor({
					model: { ...opus46, maxTokens: 32_000 },
					baseModelId: opus46.id,
					settings: { enableReasoningEffort, modelTemperature: 0.3 },
					formatted: { system: [], messages: [] },
					toolConfig: { tools: [], toolChoice: { auto: {} } },
				})

			expect(payload(true).additionalModelRequestFields?.thinking).toEqual({
				type: "adaptive",
				display: "summarized",
			})
			expect(payload(true).inferenceConfig).toEqual({ maxTokens: 32_000 })
			expect(payload(false).additionalModelRequestFields?.thinking).toBeUndefined()
			expect(payload(false).inferenceConfig).toEqual({ maxTokens: 32_000, temperature: 0.3 })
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
			const payload = payloadFor({
				model: { id: "amazon.nova-pro-v1:0", info: { ...info, supportsReasoningBudget: false } },
				baseModelId: "amazon.nova-pro-v1:0",
				settings: { awsBedrockServiceTier: tier, modelTemperature: 0.3 },
				formatted: { system: [{ text: "sys" }], messages: [{ role: "user", content: [{ text: "hi" }] }] },
				toolConfig: { tools: [], toolChoice: { auto: {} } },
			})

			await expect(client.send(new ConverseStreamCommand(payload))).rejects.toThrow("captured")
			expect(body).toMatchObject({ serviceTier: { type } })
		})

		it("sends an effort level without thinking and without anthropic_version", () => {
			const payload = payloadFor({
				model: {
					id: "anthropic.claude-opus-5-5",
					info: { ...info, supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"] },
				},
				baseModelId: "anthropic.claude-opus-5-5",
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
