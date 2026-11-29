import type { ModelInfo } from "../model.js"

// Alibaba Cloud Model Studio Coding Plan, OpenAI-compatible endpoints per region
// (https://www.alibabacloud.com/help/en/model-studio/coding-plan, https://help.aliyun.com/zh/model-studio/coding-plan).
export const QWEN_CODE_INTERNATIONAL_BASE_URL = "https://coding-intl.dashscope.aliyuncs.com/v1"
export const QWEN_CODE_CHINA_BASE_URL = "https://coding.dashscope.aliyuncs.com/v1"

// The plan's models (Coding Plan overview); context windows from the Coding Plan FAQ, output limits
// and image input from the OpenCode/OpenClaw setup pages, thinking modes from
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking. The plan is billed per call,
// so no model has a token price. supportsReasoningBinary marks the hybrid thinking models, which
// take `enable_thinking`; MiniMax-M2.5 always thinks and takes no switch.
export type QwenCodeModelId = "qwen3.7-plus" | "qwen3.6-plus" | "qwen3.5-plus" | "kimi-k2.5" | "glm-5" | "MiniMax-M2.5"

// Upstream qwen-code's Coding Plan preset lists qwen3.5-plus first, which makes it the default.
export const qwenCodeDefaultModelId: QwenCodeModelId = "qwen3.5-plus"

const codingPlanModelInfo = {
	supportsPromptCache: false,
	inputPrice: 0,
	outputPrice: 0,
	cacheWritesPrice: 0,
	cacheReadsPrice: 0,
} satisfies Partial<ModelInfo>

const qwenPlusInfo = {
	...codingPlanModelInfo,
	maxTokens: 65_536,
	contextWindow: 1_000_000,
	supportsImages: true,
	supportsReasoningBinary: true,
} satisfies ModelInfo

export const qwenCodeModels = {
	"qwen3.7-plus": { ...qwenPlusInfo, description: "Qwen3.7 Plus, hybrid thinking, image input" },
	"qwen3.6-plus": { ...qwenPlusInfo, description: "Qwen3.6 Plus, hybrid thinking, image input" },
	"qwen3.5-plus": { ...qwenPlusInfo, description: "Qwen3.5 Plus, hybrid thinking, image input" },
	"kimi-k2.5": {
		...codingPlanModelInfo,
		maxTokens: 98_304,
		contextWindow: 262_144,
		supportsImages: true,
		supportsReasoningBinary: true,
		description: "Kimi K2.5, hybrid thinking (off by default on the server), image input",
	},
	"glm-5": {
		...codingPlanModelInfo,
		maxTokens: 16_384,
		contextWindow: 202_752,
		supportsImages: false,
		supportsReasoningBinary: true,
		description: "GLM-5, hybrid thinking",
	},
	"MiniMax-M2.5": {
		...codingPlanModelInfo,
		maxTokens: 32_768,
		contextWindow: 196_608,
		supportsImages: false,
		description: "MiniMax M2.5, always thinks",
	},
} as const satisfies Record<QwenCodeModelId, ModelInfo>
