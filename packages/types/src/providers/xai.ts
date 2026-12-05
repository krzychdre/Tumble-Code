import type { ModelInfo } from "../model.js"

// https://docs.x.ai/developers/models
// https://docs.x.ai/developers/pricing
export type XAIModelId = keyof typeof xaiModels

export const xaiDefaultModelId: XAIModelId = "grok-4.7"

// xAI applies a long-context surcharge to the WHOLE request once the prompt
// reaches 200K tokens, rather than only to the excess. The prices below are the
// sub-200K rates, with `longContextPricing` carrying the doubling that kicks in
// at the threshold, which is exactly the whole-request semantics that field has.
//
// xAI does not publish a max output token limit for any Grok model, so the
// existing conservative defaults are kept rather than inventing a figure.
//
// The text models xAI retired on 2026-05-15 still resolve, so the entries stay
// for profiles pinned to them, but requests are served by grok-4.3 and billed
// at its rates. Those entries share grok-4.3's info and carry the deprecated
// flag, so the picker offers the current model instead. The reasoning effort
// fields live on the grok-4.3 entry only: the redirect applies its own effort.
// https://docs.x.ai/developers/migration/may-15-retirement
//
// Reasoning effort levels and defaults per model:
// https://docs.x.ai/developers/model-capabilities/text/reasoning
//
// `thinkingBlocks: "reasoningItems"` marks the ids that return reasoning items: the task sends
// them back unchanged (docs.grok.com/developers/advanced-api-usage/troubleshooting-reasoning).
// The non-reasoning ids, and the retired ones served with reasoning effort none, have none.
const grok43Info: ModelInfo = {
	maxTokens: 65_536,
	contextWindow: 1_000_000,
	supportsImages: true,
	supportsPromptCache: true,
	inputPrice: 1.25,
	outputPrice: 2.5,
	cacheWritesPrice: 0.2,
	cacheReadsPrice: 0.2,
	includedTools: ["search_replace"],
	excludedTools: ["apply_diff"],
	longContextPricing: {
		thresholdTokens: 200_000,
		inputPriceMultiplier: 2,
		outputPriceMultiplier: 2,
		cacheWritesPriceMultiplier: 2,
		cacheReadsPriceMultiplier: 2,
	},
}

export const xaiModels = {
	"grok-4.7": {
		maxTokens: 65_536,
		contextWindow: 500_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheWritesPrice: 0.5,
		cacheReadsPrice: 0.5,
		description:
			"xAI's flagship Grok 4.7 model with a 500K context window and configurable reasoning effort, with encrypted reasoning on the Responses API.",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		thinkingBlocks: "reasoningItems",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
	},
	"grok-4.6": {
		maxTokens: 65_536,
		contextWindow: 500_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheWritesPrice: 0.5,
		cacheReadsPrice: 0.5,
		description: "xAI's Grok 4.6 model with a 500K context window and configurable reasoning effort.",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		thinkingBlocks: "reasoningItems",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
	},
	"grok-4.5": {
		maxTokens: 65_536,
		contextWindow: 500_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheWritesPrice: 0.3,
		cacheReadsPrice: 0.3,
		description: "xAI's Grok 4.5 model with a 500K context window and configurable reasoning effort.",
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "high",
		thinkingBlocks: "reasoningItems",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
	},
	"grok-4.3": {
		...grok43Info,
		description: "xAI's Grok 4.3 model with a 1M context window and configurable reasoning effort, including none.",
		supportsReasoningEffort: ["none", "low", "medium", "high"],
		reasoningEffort: "low",
		thinkingBlocks: "reasoningItems",
	},
	// The vendor no longer serves the undated `grok-4.20`; only the dated
	// 0309 snapshot ids remain.
	"grok-4.20-0309-reasoning": {
		maxTokens: 65_536,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.25,
		outputPrice: 2.5,
		cacheWritesPrice: 0.2,
		cacheReadsPrice: 0.2,
		description: "xAI's Grok 4.20 model (0309 snapshot) with 1M context and reasoning support via Responses API.",
		thinkingBlocks: "reasoningItems",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
	},
	"grok-4.20-0309-non-reasoning": {
		maxTokens: 65_536,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.25,
		outputPrice: 2.5,
		cacheWritesPrice: 0.2,
		cacheReadsPrice: 0.2,
		description: "xAI's Grok 4.20 model (0309 snapshot) with 1M context, without reasoning.",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
	},
	"grok-4.20-multi-agent-0309": {
		maxTokens: 65_536,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.25,
		outputPrice: 2.5,
		cacheWritesPrice: 0.2,
		cacheReadsPrice: 0.2,
		description:
			"xAI's Grok 4.20 multi-agent model (0309 snapshot) with 1M context, for multi-agent orchestration.",
		thinkingBlocks: "reasoningItems",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
	},
	"grok-4-1-fast-reasoning": {
		...grok43Info,
		deprecated: true,
		description:
			"Retired on 2026-05-15; requests are served by Grok 4.3 at low reasoning effort. Select grok-4.3 instead.",
		thinkingBlocks: "reasoningItems",
	},
	"grok-4-1-fast-non-reasoning": {
		...grok43Info,
		deprecated: true,
		description:
			"Retired on 2026-05-15; requests are served by Grok 4.3 with reasoning effort none. Select grok-4.3 instead.",
	},
	"grok-4-fast-reasoning": {
		...grok43Info,
		deprecated: true,
		description:
			"Retired on 2026-05-15; requests are served by Grok 4.3 at low reasoning effort. Select grok-4.3 instead.",
		thinkingBlocks: "reasoningItems",
	},
	"grok-4-fast-non-reasoning": {
		...grok43Info,
		deprecated: true,
		description:
			"Retired on 2026-05-15; requests are served by Grok 4.3 with reasoning effort none. Select grok-4.3 instead.",
	},
	"grok-4-0709": {
		...grok43Info,
		deprecated: true,
		description:
			"Retired on 2026-05-15; requests are served by Grok 4.3 at low reasoning effort. Select grok-4.3 instead.",
		thinkingBlocks: "reasoningItems",
	},
	"grok-3-mini": {
		maxTokens: 8192,
		contextWindow: 131072,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.3,
		outputPrice: 0.5,
		cacheWritesPrice: 0.07,
		cacheReadsPrice: 0.07,
		deprecated: true,
		description: "xAI no longer lists Grok 3 Mini in its model catalog or price list. Select grok-4.3 instead.",
		supportsReasoningEffort: ["low", "high"],
		reasoningEffort: "low",
		thinkingBlocks: "reasoningItems",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-3": {
		...grok43Info,
		deprecated: true,
		description:
			"Retired on 2026-05-15; requests are served by Grok 4.3 with reasoning effort none. Select grok-4.3 instead.",
	},
} as const satisfies Record<string, ModelInfo>
