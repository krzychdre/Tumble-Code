import type { ModelInfo } from "../model.js"

// Minimax
// https://platform.minimax.io/docs/guides/models-intro
// https://platform.minimax.io/docs/guides/pricing-paygo
// https://platform.minimax.io/docs/m-plan/intro
// https://platform.minimax.io/docs/api-reference/text-anthropic-api
export type MinimaxModelId = keyof typeof minimaxModels
export const minimaxDefaultModelId: MinimaxModelId = "MiniMax-M4"

export const minimaxModels = {
	"MiniMax-M4": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		includedTools: ["search_and_replace"],
		excludedTools: ["apply_diff"],
		supportsTemperature: false,
		preserveReasoning: true,
		inputPrice: 0.8,
		outputPrice: 3.1,
		cacheWritesPrice: 0.8,
		cacheReadsPrice: 0.05,
		// Always thinks like M3.1-Flash; the API runs "max" when `output_config.effort` is omitted.
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "max",
		description:
			"MiniMax M4, MiniMax's natively multimodal flagship with a 1M context window, built for long-horizon coding. See pricing at https://platform.minimax.io/docs/pricing/overview.",
	},
	"MiniMax-M4-Highspeed": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		includedTools: ["search_and_replace"],
		excludedTools: ["apply_diff"],
		supportsTemperature: false,
		preserveReasoning: true,
		inputPrice: 1.6,
		outputPrice: 6.2,
		cacheWritesPrice: 1.6,
		cacheReadsPrice: 0.1,
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "max",
		description:
			"MiniMax M4 Highspeed, the same model as MiniMax M4 with about 2-3x the output speed. Pay-as-you-go only, not part of the M Plan. See pricing at https://platform.minimax.io/docs/pricing/overview.",
	},
	"MiniMax-M3": {
		// MiniMax's recommended max_tokens (the maximum is 524,288); thinking tokens count toward it.
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		includedTools: ["search_and_replace"],
		excludedTools: ["apply_diff"],
		// Thinking is off unless the request sends `thinking: { type: "adaptive" }`; no effort levels.
		supportsReasoningBinary: true,
		// The API ignores temperature and always samples at 1.
		supportsTemperature: false,
		preserveReasoning: true,
		inputPrice: 0.3,
		outputPrice: 1.2,
		// Caching is automatic: only hits are discounted, a write bills as input.
		cacheWritesPrice: 0.3,
		cacheReadsPrice: 0.06,
		// Above 512k input tokens the whole request bills at double the standard rates.
		longContextPricing: {
			thresholdTokens: 512_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
		description:
			"MiniMax M3, MiniMax's frontier multimodal coding model with a 1M context window. See pricing at https://platform.minimax.io/docs/pricing/overview.",
	},
	"MiniMax-M3.1-Flash": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		includedTools: ["search_and_replace"],
		excludedTools: ["apply_diff"],
		supportsTemperature: false,
		preserveReasoning: true,
		inputPrice: 0.15,
		outputPrice: 0.6,
		cacheWritesPrice: 0.15,
		cacheReadsPrice: 0.015,
		// Always thinks: `thinking: { type: "disabled" }` and effort "none" return 400. The depth goes in
		// `output_config.effort`; the API runs "max" when it is omitted.
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "max",
		description:
			"MiniMax M3.1 Flash, a fast multimodal coding model with a 1M context window and tunable thinking depth. See pricing at https://platform.minimax.io/docs/pricing/overview.",
	},
	// DeepSeek V4.1 Flash (1214) served by MiniMax; thinks by default, priced at the peak rate.
	"DeepSeek-Flash": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		includedTools: ["search_and_replace"],
		excludedTools: ["apply_diff"],
		supportsTemperature: false,
		preserveReasoning: true,
		inputPrice: 0.3,
		outputPrice: 1.2,
		cacheWritesPrice: 0.3,
		cacheReadsPrice: 0.006,
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		description:
			"DeepSeek V4.1 Flash (1214), a third-party model served by MiniMax with a 1M context window and text and image input. Off-peak hours (outside 01:00-04:00 and 06:00-10:00 UTC on weekdays) cost half. See pricing at https://platform.minimax.io/docs/pricing/overview.",
	},
	// The M2 family was retired on 2026-11-18 and is no longer served: https://platform.minimax.io/docs/faq/models
} as const satisfies Record<string, ModelInfo>
