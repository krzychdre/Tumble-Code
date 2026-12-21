import type { ModelInfo } from "../model.js"
import type { ZaiApiLine } from "../provider-config/configs.js"

// Z AI
// https://docs.z.ai/guides/llm/glm-4-32b-0414-128k
// https://docs.z.ai/guides/llm/glm-4.5
// https://docs.z.ai/guides/llm/glm-4.6
// https://docs.z.ai/guides/llm/glm-5.1
// https://docs.z.ai/guides/llm/glm-5.3
// https://docs.z.ai/guides/llm/glm-5.4
// https://docs.z.ai/guides/vlm/glm-5.3-flash
// https://docs.z.ai/guides/llm/glm-5-turbo
// https://docs.z.ai/guides/vlm/glm-5v-turbo
// https://docs.z.ai/guides/capabilities/thinking ("`reasoning_effort` ... is only supported by
// `GLM-5.2` and above"): the older thinking models have only the `thinking.type` toggle
// (supportsReasoningBinary), GLM-5.2 and later an effort list.
// https://docs.z.ai/guides/overview/pricing
// https://bigmodel.cn/pricing
//
// Output ceilings (`maxTokens`) follow the "maximum max_tokens" table in
// https://docs.z.ai/guides/overview/concept-param#max_tokens and
// https://docs.bigmodel.cn/cn/guide/start/concept-param#max_tokens (128K for GLM-4.6 and
// newer, 96K for the GLM-4.5 family, 32K for GLM-4.6V, 16K for GLM-4.5V and GLM-4-32B).
// `supportsMaxTokens` (the max-output slider) is set wherever that ceiling is above the
// default 20%-of-context clamp; src/api/providers/__tests__/zai-model-limits.spec.ts pins
// every entry.
//
// Mainland prices are converted from the CNY list price at 7.0 CNY/USD, using the
// base tier (input length below 32k tokens) for models with tiered pricing.
//
// Images may not exceed 6000*6000 px (`image_url.url` in https://docs.z.ai/api-reference/llm/chat-completion
// and its docs.bigmodel.cn counterpart).
const ZAI_IMAGES = { maxImageSide: 6000 } satisfies Partial<ModelInfo>

export type InternationalZAiModelId = keyof typeof internationalZAiModels
export const internationalZAiDefaultModelId: InternationalZAiModelId = "glm-5.4"
export const internationalZAiModels = {
	"glm-4.5": {
		maxTokens: 98_304,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0.6,
		outputPrice: 2.2,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.11,
		description:
			"GLM-4.5 is Zhipu's latest featured model. Its comprehensive capabilities in reasoning, coding, and agent reach the state-of-the-art (SOTA) level among open-source models, with a context length of up to 128k.",
	},
	"glm-4.5-air": {
		maxTokens: 98_304,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0.2,
		outputPrice: 1.1,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.03,
		description:
			"GLM-4.5-Air is the lightweight version of GLM-4.5. It balances performance and cost-effectiveness, and can flexibly switch to hybrid thinking models.",
	},
	"glm-4.5-x": {
		maxTokens: 98_304,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 2.2,
		outputPrice: 8.9,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.45,
		description:
			"GLM-4.5-X is a high-performance variant optimized for strong reasoning with ultra-fast responses.",
	},
	"glm-4.5-airx": {
		maxTokens: 98_304,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 1.1,
		outputPrice: 4.5,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.22,
		description: "GLM-4.5-AirX is a lightweight, ultra-fast variant delivering strong performance with lower cost.",
	},
	"glm-4.5-flash": {
		maxTokens: 98_304,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0,
		outputPrice: 0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0,
		description: "GLM-4.5-Flash is a free, high-speed model excellent for reasoning, coding, and agentic tasks.",
	},
	"glm-4.5v": {
		maxTokens: 16_384,
		contextWindow: 65_536,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		inputPrice: 0.6,
		outputPrice: 1.8,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.11,
		description:
			"GLM-4.5V is Z.AI's multimodal visual reasoning model (image/video/text/file input), optimized for GUI tasks, grounding, and document/video understanding.",
	},
	"glm-4.6v": {
		maxTokens: 32_768,
		contextWindow: 131_072,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0.3,
		outputPrice: 0.9,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.05,
		description:
			"GLM-4.6V is an advanced multimodal vision model with improved performance and cost-efficiency for visual understanding tasks.",
	},
	"glm-4.6": {
		maxTokens: 131_072,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0.6,
		outputPrice: 2.2,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.11,
		description:
			"GLM-4.6 is Zhipu's newest model with an extended context window of up to 200k tokens, providing enhanced capabilities for processing longer documents and conversations.",
	},
	"glm-4.7": {
		maxTokens: 131_072,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		supportsReasoningBinary: true,
		preserveReasoning: true,
		inputPrice: 0.6,
		outputPrice: 2.2,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.11,
		description:
			"GLM-4.7 is Zhipu's latest model with built-in thinking capabilities enabled by default. It provides enhanced reasoning for complex tasks while maintaining fast response times.",
	},
	"glm-5": {
		maxTokens: 131_072,
		contextWindow: 202_752,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		supportsReasoningBinary: true,
		preserveReasoning: true,
		inputPrice: 1.0,
		outputPrice: 3.2,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.2,
		description:
			"GLM-5 is Zhipu's next-generation model with a 202k context window and built-in thinking capabilities. It delivers state-of-the-art reasoning, coding, and agentic performance.",
	},
	"glm-5.1": {
		maxTokens: 131_072,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		supportsReasoningBinary: true,
		preserveReasoning: true,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.26,
		description:
			"GLM-5.1 has a 200k context window, 128k max output, and built-in thinking capabilities. It delivers strong reasoning, coding, and agentic performance.",
	},
	"glm-5.2": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		supportsReasoningEffort: ["disable", "high", "max"],
		reasoningEffort: "high",
		preserveReasoning: true,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.26,
		description:
			"GLM-5.2 has a 1M context window, 128k max output, and dual thinking-effort modes (High/Max). It delivers strong long-context reasoning, coding, and agentic performance for extended engineering sessions.",
	},
	"glm-5.3": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		// GLM-5.3 always reasons: the API rejects `thinking: { type: "disabled" }`, so
		// "disable" is deliberately absent here. It also only accepts low/high/max.
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.26,
		description:
			"GLM-5.3 is Zhipu's flagship model, built on the GLM-5.2 base with post-training focused on complex software engineering and long-horizon agent tasks. It has a 1M context window, 128k max output, and always-on reasoning with low/high/max effort levels.",
	},
	"glm-5.4": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		// Always reasons like GLM-5.3: only low/high/max, no "disable".
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.26,
		description:
			"GLM-5.4 is Zhipu's flagship model, a Loop Transformer on the GLM-5 base built for generalized coding and long-horizon agent tasks. It has a 1M context window, 128k max output, image, video, file and text input, and always-on reasoning with low/high/max effort levels.",
	},
	"glm-5.3-flash": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		// Always reasons like GLM-5.3: the API rejects `thinking: { type: "disabled" }`
		// and accepts only low/high/max, so "disable" is deliberately absent.
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 0.15,
		outputPrice: 0.5,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.03,
		description:
			"GLM-5.3-Flash is a high-speed variant of GLM-5.3 with a 1M context window and 128k max output, accepting image, video, file, and text input.",
	},
	"glm-5.3-flashx": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 0.37,
		outputPrice: 1.25,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.075,
		description:
			"GLM-5.3-FlashX is an ultra-fast variant of GLM-5.3 with a 1M context window and 128k max output, for high-throughput multimodal workloads.",
	},
	"glm-5.3-flashx-legal": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 0.37,
		outputPrice: 1.25,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.075,
		description:
			"GLM-5.3-FlashX-Legal is the legal-specialized variant of GLM-5.3-FlashX, at the same price, with a 1M context window and 128k max output.",
	},
	"glm-4.7-flash": {
		maxTokens: 131_072,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0,
		outputPrice: 0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0,
		description:
			"GLM-4.7-Flash is a free, high-speed variant of GLM-4.7 offering fast responses for reasoning and coding tasks.",
	},
	"glm-4.7-flashx": {
		maxTokens: 131_072,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0.07,
		outputPrice: 0.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.01,
		description:
			"GLM-4.7-FlashX is an ultra-fast variant of GLM-4.7 with exceptional speed and cost-effectiveness for high-throughput applications.",
	},
	"glm-4.6v-flash": {
		maxTokens: 32_768,
		contextWindow: 131_072,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0,
		outputPrice: 0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0,
		description:
			"GLM-4.6V-Flash is a free, high-speed multimodal vision model for rapid image understanding and visual reasoning tasks.",
	},
	"glm-4.6v-flashx": {
		maxTokens: 32_768,
		contextWindow: 131_072,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0.04,
		outputPrice: 0.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.004,
		description:
			"GLM-4.6V-FlashX is an ultra-fast multimodal vision model optimized for high-speed visual processing at low cost.",
	},
	"glm-4-32b-0414-128k": {
		maxTokens: 16_384,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.1,
		outputPrice: 0.1,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0,
		description: "GLM-4-32B is a 32 billion parameter model with 128k context length, optimized for efficiency.",
	},
} as const satisfies Record<string, ModelInfo>

// The mainland China endpoints serve the same models as the international ones (minus
// GLM-4-32B) but bill in CNY, and a few report a 204,800-token context window instead of
// 200,000. GLM-5-Turbo and GLM-5V-Turbo were dropped from the international price list
// but the mainland endpoints still serve them, so their full records live below and the
// mainland table derives from them like the international entries. Each mainland entry
// is the base entry with only these fields replaced; the table order is the order the
// mainland list is shown in.
const mainlandOnlyZAiModels = {
	"glm-5-turbo": {
		maxTokens: 131_072,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		supportsReasoningBinary: true,
		preserveReasoning: true,
		inputPrice: 1.2,
		outputPrice: 4.0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.24,
		description:
			"GLM-5-Turbo is a foundation model optimized for agent workflows, with a 200k context window and 128k max output. It is tuned for reliable tool calling, instruction following, and long-horizon task execution.",
	},
	"glm-5v-turbo": {
		maxTokens: 131_072,
		contextWindow: 200_000,
		supportsImages: true,
		...ZAI_IMAGES,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		supportsReasoningBinary: true,
		preserveReasoning: true,
		inputPrice: 1.2,
		outputPrice: 4.0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.24,
		description:
			"GLM-5V-Turbo is Z.AI's multimodal coding model, built for vision-based coding and GUI agent workflows. It accepts image, video, text, and file input, with a 200k context window and 128k max output.",
	},
} as const satisfies Record<string, ModelInfo>

const zaiModelRecords = { ...internationalZAiModels, ...mainlandOnlyZAiModels }

/**
 * Whether a Z.ai model always reasons. The API rejects `thinking: { type: "disabled" }` for
 * these models, and their effort list is the one without "disable".
 *
 * @see https://docs.z.ai/guides/capabilities/thinking
 */
export const zaiModelAlwaysReasons = (info: ModelInfo): boolean =>
	Array.isArray(info.supportsReasoningEffort) && !info.supportsReasoningEffort.includes("disable")

// Longest first, so "glm-5.3-flash" wins over "glm-5.3" and "glm-5.2" over "glm-5".
const zaiModelIdsLongestFirst = Object.keys(zaiModelRecords).sort((a, b) => b.length - a.length)

/**
 * The Z.ai record of a GLM model served under another id, as local servers do
 * (`zai-org/GLM-5.4-FP8`, `GLM-5.3-NVFP4`): the longest Z.ai id the id contains.
 */
export function findZaiModelInId(modelId: string): ModelInfo | undefined {
	const normalized = modelId.toLowerCase()
	const id = zaiModelIdsLongestFirst.find((zaiId) => normalized.includes(zaiId))
	return id === undefined ? undefined : zaiModelRecords[id as keyof typeof zaiModelRecords]
}

const mainlandZAiOverrides = {
	"glm-4.5": { inputPrice: 0.29, outputPrice: 1.14, cacheReadsPrice: 0.057 },
	"glm-4.5-air": { inputPrice: 0.11, outputPrice: 0.29, cacheReadsPrice: 0.023 },
	"glm-4.5-x": { inputPrice: 0.29, outputPrice: 1.14, cacheReadsPrice: 0.057 },
	"glm-4.5-airx": { inputPrice: 0.1, outputPrice: 0.6, cacheReadsPrice: 0.02 },
	"glm-4.5-flash": {},
	"glm-4.5v": { inputPrice: 0.29, outputPrice: 0.86, cacheReadsPrice: 0.057 },
	"glm-4.6": { contextWindow: 204_800, inputPrice: 0.29, outputPrice: 1.14, cacheReadsPrice: 0.057 },
	"glm-4.7": { contextWindow: 204_800, inputPrice: 0.29, outputPrice: 1.14, cacheReadsPrice: 0.057 },
	"glm-5": { inputPrice: 0.57, outputPrice: 2.57, cacheReadsPrice: 0.14 },
	"glm-5-turbo": { contextWindow: 204_800, inputPrice: 0.71, outputPrice: 3.14, cacheReadsPrice: 0.17 },
	"glm-5.1": { contextWindow: 204_800, inputPrice: 0.86, outputPrice: 3.43, cacheReadsPrice: 0.19 },
	"glm-5.2": { inputPrice: 1.14, outputPrice: 4.0, cacheReadsPrice: 0.29 },
	"glm-5.3": { inputPrice: 1.14, outputPrice: 4.0, cacheReadsPrice: 0.29 },
	"glm-5.4": { inputPrice: 1.14, outputPrice: 4.0, cacheReadsPrice: 0.29 },
	"glm-5.3-flash": { inputPrice: 0.11, outputPrice: 0.4, cacheReadsPrice: 0.033 },
	"glm-5.3-flashx": { inputPrice: 0.29, outputPrice: 1.0, cacheReadsPrice: 0.081 },
	"glm-5.3-flashx-legal": { inputPrice: 0.29, outputPrice: 1.0, cacheReadsPrice: 0.081 },
	"glm-4.7-flash": { contextWindow: 204_800 },
	"glm-4.7-flashx": { contextWindow: 204_800, inputPrice: 0.07, outputPrice: 0.43, cacheReadsPrice: 0.014 },
	"glm-4.6v": { inputPrice: 0.14, outputPrice: 0.43, cacheReadsPrice: 0.029 },
	"glm-4.6v-flash": {},
	"glm-4.6v-flashx": { inputPrice: 0.02, outputPrice: 0.21, cacheReadsPrice: 0.004 },
	"glm-5v-turbo": { contextWindow: 204_800, inputPrice: 0.71, outputPrice: 3.14, cacheReadsPrice: 0.17 },
} as const satisfies Partial<
	Record<
		keyof typeof zaiModelRecords,
		Partial<Pick<ModelInfo, "contextWindow" | "inputPrice" | "outputPrice" | "cacheReadsPrice">>
	>
>

type MainlandZAiOverrides = typeof mainlandZAiOverrides

export type MainlandZAiModelId = keyof MainlandZAiOverrides
export const mainlandZAiDefaultModelId: MainlandZAiModelId = "glm-5.4"
export const mainlandZAiModels = Object.fromEntries(
	Object.entries(mainlandZAiOverrides).map(([id, override]) => [
		id,
		{ ...zaiModelRecords[id as MainlandZAiModelId], ...override },
	]),
) as {
	readonly [K in MainlandZAiModelId]: Omit<(typeof zaiModelRecords)[K], keyof MainlandZAiOverrides[K]> &
		MainlandZAiOverrides[K]
} satisfies Record<string, ModelInfo>

export const ZAI_DEFAULT_TEMPERATURE = 0.6

// The Coding Plan lines serve only GLM-5.4, GLM-5.3 and GLM-5.3-Flash
// (https://docs.z.ai/devpack/faq, https://docs.bigmodel.cn/cn/coding-plan/faq).
const codingPlanModelIds = ["glm-5.4", "glm-5.3", "glm-5.3-flash"] as const
type CodingPlanModelId = (typeof codingPlanModelIds)[number]

const codingPlanModels = <M extends Record<CodingPlanModelId, ModelInfo>>(models: M) =>
	Object.fromEntries(codingPlanModelIds.map((id) => [id, models[id]])) as Pick<M, CodingPlanModelId>

type ZaiApiLineConfig = {
	name: string
	baseUrl: string
	isChina: boolean
	models: Readonly<Record<string, ModelInfo>>
	defaultModelId: string
}

/** An API line whose default model is one of its models. */
const zaiApiLine = <M extends Readonly<Record<string, ModelInfo>>>(
	line: ZaiApiLineConfig & { models: M; defaultModelId: keyof M & string },
) => line

export const zaiApiLineConfigs = {
	international_coding: zaiApiLine({
		name: "International Coding",
		baseUrl: "https://api.z.ai/api/coding/paas/v4",
		isChina: false,
		models: codingPlanModels(internationalZAiModels),
		defaultModelId: "glm-5.4",
	}),
	china_coding: zaiApiLine({
		name: "China Coding",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		isChina: true,
		models: codingPlanModels(mainlandZAiModels),
		defaultModelId: "glm-5.4",
	}),
	international_api: zaiApiLine({
		name: "International API",
		baseUrl: "https://api.z.ai/api/paas/v4",
		isChina: false,
		models: internationalZAiModels,
		defaultModelId: internationalZAiDefaultModelId,
	}),
	china_api: zaiApiLine({
		name: "China API",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		isChina: true,
		models: mainlandZAiModels,
		defaultModelId: mainlandZAiDefaultModelId,
	}),
} satisfies Record<ZaiApiLine, ZaiApiLineConfig>

/** The API line a Z.ai profile uses: the configured one, or International Coding when unset. */
export const getZaiApiLineConfig = (line: ZaiApiLine | undefined) => zaiApiLineConfigs[line ?? "international_coding"]

/** Whether a Z.ai API line is a mainland China endpoint (its own API key page). */
export const isZaiChinaLine = (line: ZaiApiLine | undefined): boolean => getZaiApiLineConfig(line).isChina
