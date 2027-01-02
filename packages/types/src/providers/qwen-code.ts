import type { ModelInfo } from "../model.js"

// Alibaba Cloud Model Studio Token Plan, OpenAI-compatible endpoints per region: Singapore
// (https://www.alibabacloud.com/help/en/model-studio/more-tools) and Beijing
// (https://help.aliyun.com/zh/model-studio/more-tools).
export const QWEN_CODE_INTERNATIONAL_BASE_URL = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
export const QWEN_CODE_CHINA_BASE_URL = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"

// The plan's text models (Personal and Team Edition overviews); context windows, output limits and
// image input from the Token Plan block of https://www.alibabacloud.com/help/en/model-studio/opencode.
// Thinking from https://www.alibabacloud.com/help/en/model-studio/deep-thinking and the
// `reasoning_effort` table of https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions:
// supportsReasoningBinary marks the hybrid models switched by `enable_thinking` alone; an effort list
// marks the models that take `reasoning_effort` ("disable" when `enable_thinking: false` turns
// thinking off); a model with neither always thinks at its own depth. The plan is billed in
// Credits, so no model has a token price.
export type QwenCodeModelId =
	| "qwen4-max"
	| "qwen3.8-max"
	| "qwen3.8-flash"
	| "qwen3.7-max"
	| "qwen3.7-plus"
	| "qwen3.6-plus"
	| "qwen3.6-flash"
	| "deepseek-v4.1-flash"
	| "deepseek-v4.1-flash-1214"
	| "deepseek-v4.1-flash-1017"
	| "deepseek-v4-pro"
	| "deepseek-v4-pro-0813"
	| "deepseek-v4-flash-0731"
	| "glm-5.4"
	| "glm-5.3"
	| "glm-5.2"
	| "glm-5.1"
	| "glm-5"
	| "kimi-k2.7-code"
	| "kimi-k2.6"
	| "kimi-k2.5"
	| "MiniMax-M2.5"

// Upstream qwen-code's Token Plan preset lists qwen3.7-plus first, which makes it the default; both
// editions have it.
export const qwenCodeDefaultModelId: QwenCodeModelId = "qwen3.7-plus"

const TEAM_ONLY = "Token Plan Team Edition only."

const tokenPlanModelInfo = {
	supportsPromptCache: false,
	inputPrice: 0,
	outputPrice: 0,
	cacheWritesPrice: 0,
	cacheReadsPrice: 0,
} satisfies Partial<ModelInfo>

// Qwen scales an image down to a pixel limit counted in 32x32 px tokens: 16384 tokens for qwen4-max
// (default `detail: high`), 2560 for Qwen3.x (default `max_pixels`), with no side limit
// (https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions, `detail` and
// `max_pixels`). The third-party models are not in those docs.
const QWEN4_IMAGES = { maxImageTokens: 16_384, imagePatchSize: 32 } satisfies Partial<ModelInfo>
const QWEN3_IMAGES = { maxImageTokens: 2_560, imagePatchSize: 32 } satisfies Partial<ModelInfo>
const millionContext = { ...tokenPlanModelInfo, contextWindow: 1_000_000 }
const glmInfo = { ...tokenPlanModelInfo, maxTokens: 16_384, contextWindow: 202_752, supportsImages: false }
const kimiInfo = { ...tokenPlanModelInfo, maxTokens: 98_304, contextWindow: 262_144, supportsImages: true }

export const qwenCodeModels = {
	"qwen4-max": {
		...millionContext,
		maxTokens: 262_144,
		supportsImages: true,
		...QWEN4_IMAGES,
		supportsReasoningEffort: ["disable", "low", "high", "xhigh"],
		reasoningEffort: "high",
		description: "Qwen4 Max, image input",
	},
	"qwen3.8-max": {
		...millionContext,
		maxTokens: 131_072,
		supportsImages: true,
		...QWEN3_IMAGES,
		supportsReasoningEffort: ["disable", "low", "medium", "xhigh"],
		reasoningEffort: "xhigh",
		description: "Qwen3.8 Max, image input",
	},
	"qwen3.8-flash": {
		...millionContext,
		maxTokens: 131_072,
		supportsImages: true,
		...QWEN3_IMAGES,
		supportsReasoningEffort: ["disable", "low", "medium", "xhigh"],
		reasoningEffort: "xhigh",
		description: "Qwen3.8 Flash, image input",
	},
	"qwen3.7-max": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: false,
		supportsReasoningBinary: true,
		description: "Qwen3.7 Max, hybrid thinking",
	},
	"qwen3.7-plus": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: true,
		...QWEN3_IMAGES,
		supportsReasoningBinary: true,
		description: "Qwen3.7 Plus, hybrid thinking, image input",
	},
	"qwen3.6-plus": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: true,
		...QWEN3_IMAGES,
		supportsReasoningBinary: true,
		description: `Qwen3.6 Plus, hybrid thinking, image input. ${TEAM_ONLY}`,
	},
	"qwen3.6-flash": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: true,
		...QWEN3_IMAGES,
		supportsReasoningEffort: ["disable", "low", "medium", "xhigh"],
		reasoningEffort: "xhigh",
		description: "Qwen3.6 Flash, image input",
	},
	"deepseek-v4.1-flash": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: true,
		preserveReasoning: true,
		supportsReasoningEffort: ["disable", "low", "high", "max"],
		reasoningEffort: "high",
		description: "DeepSeek V4.1 Flash, image input",
	},
	"deepseek-v4.1-flash-1214": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: true,
		supportsReasoningBinary: true,
		description: "DeepSeek V4.1 Flash 1214, hybrid thinking, image input",
	},
	"deepseek-v4.1-flash-1017": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: true,
		supportsReasoningBinary: true,
		description: "DeepSeek V4.1 Flash 1017, hybrid thinking, image input",
	},
	"deepseek-v4-pro": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: false,
		preserveReasoning: true,
		supportsReasoningEffort: ["disable", "high", "max"],
		reasoningEffort: "high",
		description: "DeepSeek V4 Pro",
	},
	"deepseek-v4-pro-0813": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: false,
		supportsReasoningEffort: ["disable", "low", "high", "max"],
		reasoningEffort: "high",
		description: "DeepSeek V4 Pro 0813",
	},
	"deepseek-v4-flash-0731": {
		...millionContext,
		maxTokens: 65_536,
		supportsImages: false,
		supportsReasoningEffort: ["disable", "low", "high", "max"],
		reasoningEffort: "high",
		description: "DeepSeek V4 Flash 0731",
	},
	// Not in Alibaba's thinking docs yet; thinking as for glm-5.3.
	"glm-5.4": {
		...tokenPlanModelInfo,
		maxTokens: 131_072,
		contextWindow: 1_048_576,
		supportsImages: true,
		preserveReasoning: true,
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "max",
		description: "GLM-5.4, always thinks, image input",
	},
	// Always thinks: enable_thinking false fails the request.
	"glm-5.3": {
		...glmInfo,
		preserveReasoning: true,
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "max",
		description: "GLM-5.3, always thinks",
	},
	"glm-5.2": {
		...glmInfo,
		supportsReasoningEffort: ["disable", "high", "max"],
		reasoningEffort: "high",
		description: "GLM-5.2",
	},
	"glm-5.1": {
		...glmInfo,
		supportsReasoningEffort: ["disable", "high", "max"],
		reasoningEffort: "high",
		description: `GLM-5.1. ${TEAM_ONLY}`,
	},
	"glm-5": {
		...glmInfo,
		supportsReasoningEffort: ["disable", "high", "max"],
		reasoningEffort: "high",
		description: `GLM-5. ${TEAM_ONLY}`,
	},
	"kimi-k2.7-code": {
		...kimiInfo,
		preserveReasoning: true,
		description: `Kimi K2.7 Code, always thinks, image input. ${TEAM_ONLY}`,
	},
	"kimi-k2.6": {
		...kimiInfo,
		supportsReasoningBinary: true,
		description: `Kimi K2.6, hybrid thinking (off by default on the server), image input. ${TEAM_ONLY}`,
	},
	"kimi-k2.5": {
		...kimiInfo,
		supportsReasoningBinary: true,
		description: `Kimi K2.5, hybrid thinking (off by default on the server), image input. ${TEAM_ONLY}`,
	},
	"MiniMax-M2.5": {
		...tokenPlanModelInfo,
		maxTokens: 32_768,
		contextWindow: 196_608,
		supportsImages: false,
		preserveReasoning: true,
		description: `MiniMax M2.5, always thinks. ${TEAM_ONLY}`,
	},
} as const satisfies Record<QwenCodeModelId, ModelInfo>
