import type { ModelInfo } from "../model.js"

// https://docs.anthropic.com/en/docs/about-claude/models
// https://platform.claude.com/docs/en/about-claude/pricing

// Claude Code's documented default output limit (CLAUDE_CODE_MAX_OUTPUT_TOKENS, code.claude.com/docs/en/env-vars).
const CLAUDE_DEFAULT_MAX_TOKENS = 32_000

// Image tiers (https://platform.claude.com/docs/en/build-with-claude/vision, Resolution and token cost):
// Claude 4.7 and later downscale past a 2576 px long edge or 4784 visual tokens of 28x28 px, older
// models past 1568 px or 1568 tokens.
const CLAUDE_HIGH_RES_IMAGES = {
	maxImageSide: 2576,
	maxImagePixels: 4784 * 28 * 28,
	imagePatchSize: 28,
} satisfies Partial<ModelInfo>
const CLAUDE_STANDARD_IMAGES = {
	maxImageSide: 1568,
	maxImagePixels: 1568 * 28 * 28,
	imagePatchSize: 28,
} satisfies Partial<ModelInfo>

/**
 * One record per Claude model as the direct Anthropic API serves it: limits, capabilities and
 * Anthropic's prices. The Anthropic, Vertex and Bedrock tables spread these records and add or
 * replace their platform fields, so a price or limit change is made once here.
 *
 * Thinking (https://platform.claude.com/docs/en/build-with-claude/thinking, Configuring thinking): models
 * with adaptive thinking set `supportsReasoningBinary`, the older ones `supportsReasoningBudget`
 * (budget_tokens). `thinkingOff` is the value that turns thinking off where omitting `thinking` does not
 * (on Opus 4.6 to 4.8 an omitted `thinking` is off), or "unavailable" where thinking cannot be turned off.
 */
export const claudeModels = {
	"opus-5-5": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000, // 1M native, both the default and the maximum.
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 4.0, // $4 per million input tokens
		outputPrice: 20.0, // $20 per million output tokens
		cacheWritesPrice: 5.0, // $5 per million tokens (1.25x input, 5-minute TTL)
		cacheReadsPrice: 0.2, // $0.20 per million tokens
		// Forced tool_choice (`any`/`tool`) is rejected; we only ever send `auto`.
		thinkingBlocks: "preserved",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "medium",
		supportsReasoningBinary: true,
		thinkingOff: { type: "unavailable" },
		supportsTemperature: false,
		description:
			"Claude Opus 5.5 succeeds Opus 5 for long-running agentic coding and knowledge work, at a lower price.",
	},
	"opus-5": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000, // 1M native, both the default and the maximum.
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "disabled", maxEffort: "high" },
		supportsTemperature: false,
		description:
			"Claude Opus 5 is Anthropic's model for complex agentic coding and enterprise work, strongest on deep reasoning and long-horizon tasks.",
	},
	"sonnet-5-5": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000, // 1M native at standard prices, no beta header.
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 2.0, // $2 per million input tokens
		outputPrice: 10.0, // $10 per million output tokens
		cacheWritesPrice: 2.5, // $2.50 per million tokens (5-minute TTL)
		cacheReadsPrice: 0.1, // $0.10 per million tokens (0.05x input, pricing page 2026-10-17)
		// `{type: "disabled"}` is rejected; `between_tools` turns off the up-front thinking.
		// Forced tool_choice (`any`/`tool`) is rejected too; we only send `auto`.
		thinkingBlocks: "preserved",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "between_tools", maxEffort: "high" },
		supportsTemperature: false,
		description:
			"Claude Sonnet 5.5 succeeds Sonnet 5 as the best combination of speed and intelligence, for everyday coding, agentic and enterprise work.",
	},
	"sonnet-5": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000,
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 2.0, // $2 per million input tokens
		outputPrice: 10.0, // $10 per million output tokens
		cacheWritesPrice: 2.5, // $2.50 per million tokens
		cacheReadsPrice: 0.2, // $0.20 per million tokens
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "disabled" },
		supportsTemperature: false,
		description:
			"Claude Sonnet 5 offers the best combination of speed and intelligence in the Sonnet tier, reaching near-Opus quality on coding and agentic work.",
	},
	"sonnet-4-6": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000, // 1M native at standard prices, no beta header.
		supportsImages: true,
		...CLAUDE_STANDARD_IMAGES,
		supportsPromptCache: true,
		inputPrice: 3.0, // $3 per million input tokens
		outputPrice: 15.0, // $15 per million output tokens
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
	},
	"opus-4-6": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000, // 1M native at standard prices, no beta header.
		supportsImages: true,
		...CLAUDE_STANDARD_IMAGES,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
	},
	"opus-4-7": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000,
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		supportsTemperature: false,
	},
	"opus-4-8": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000, // 1M native at standard prices, no beta header (same as 4.7)
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens (regular tier)
		outputPrice: 25.0, // $25 per million output tokens (regular tier)
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		supportsTemperature: false,
	},
	"fable-5-2": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000,
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 8.0, // $8 per million input tokens
		outputPrice: 40.0, // $40 per million output tokens
		cacheWritesPrice: 10.0, // $10 per million tokens (1.25x input, 5-minute TTL)
		cacheReadsPrice: 0.2, // $0.20 per million tokens
		// The 1h cache write is $16, which the catalog has no field for (the settings
		// only use the 5m rate).
		thinkingBlocks: "preserved",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "unavailable" },
		supportsTemperature: false,
		description:
			"Claude Fable 5.2 is Anthropic's most capable model, for demanding reasoning and long-horizon agentic work.",
	},
	"fable-5-1": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000,
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 10.0, // $10 per million input tokens
		outputPrice: 50.0, // $50 per million output tokens
		cacheWritesPrice: 12.5, // $12.50 per million tokens
		cacheReadsPrice: 0.25, // $0.25 per million tokens (a quarter of Fable 5's rate)
		// Rejects forced tool_choice (`any`/`tool`), which we never send.
		thinkingBlocks: "preserved",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "unavailable" },
		supportsTemperature: false,
		description:
			"Claude Fable 5.1 is Anthropic's most capable widely released model, succeeding Fable 5 with stronger long-running agentic coding and research.",
	},
	"mythos-5-2": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000,
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 8.0, // $8 per million input tokens
		outputPrice: 40.0, // $40 per million output tokens
		cacheWritesPrice: 10.0, // $10 per million tokens (5-minute TTL; the 1h write is $16)
		cacheReadsPrice: 0.2, // $0.20 per million tokens
		thinkingBlocks: "preserved",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "unavailable" },
		supportsTemperature: false,
		description:
			"Claude Mythos 5.2 has the same specifications and pricing as Claude Fable 5.2, and is available only to organizations verified through Anthropic's verification programs.",
	},
	"mythos-5-1": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000,
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 10.0, // $10 per million input tokens
		outputPrice: 50.0, // $50 per million output tokens
		cacheWritesPrice: 12.5, // $12.50 per million tokens (5-minute TTL; the 1h write is $20)
		cacheReadsPrice: 0.25, // $0.25 per million tokens
		thinkingBlocks: "preserved",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "unavailable" },
		supportsTemperature: false,
		description:
			"Claude Mythos 5.1 has the same specifications and pricing as Claude Fable 5.1, and is available only to organizations verified through Anthropic's verification programs.",
	},
	"mythos-5": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000,
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 10.0, // $10 per million input tokens
		outputPrice: 50.0, // $50 per million output tokens
		cacheWritesPrice: 12.5, // $12.50 per million tokens (5-minute TTL; the 1h write is $20)
		cacheReadsPrice: 1.0, // $1.00 per million tokens
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "unavailable" },
		supportsTemperature: false,
		description:
			"Claude Mythos 5 has the same specifications and pricing as Claude Fable 5, and is available only to organizations verified through Anthropic's verification programs.",
	},
	"fable-5": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000,
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 10.0, // $10 per million input tokens
		outputPrice: 50.0, // $50 per million output tokens
		cacheWritesPrice: 12.5, // $12.50 per million tokens
		cacheReadsPrice: 1.0, // $1.00 per million tokens
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		supportsReasoningBinary: true,
		thinkingOff: { type: "unavailable" },
		supportsTemperature: false,
		description:
			"Claude Fable 5 is Anthropic's most capable widely released model for the most demanding reasoning and long-horizon agentic work.",
	},
	"opus-4-5": {
		maxTokens: 64_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 200_000,
		supportsImages: true,
		...CLAUDE_STANDARD_IMAGES,
		supportsPromptCache: true,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		supportsReasoningBudget: true,
		thinkingBlocks: "signed",
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "high",
	},
	"haiku-5-5": {
		maxTokens: 128_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 1_000_000, // 1M native, no beta header.
		supportsImages: true,
		...CLAUDE_HIGH_RES_IMAGES,
		supportsPromptCache: true,
		inputPrice: 0.1, // $0.10 per million input tokens (prompts up to 100K tokens)
		outputPrice: 0.5, // $0.50 per million output tokens (prompts up to 100K tokens)
		cacheWritesPrice: 0.125, // $0.125 per million tokens (1.25x input, 5-minute TTL)
		cacheReadsPrice: 0.01, // $0.01 per million tokens (0.1x input)
		// A request whose prompt (uncached input plus cache writes and reads) is over 100K tokens
		// pays five times every price: $0.50 input, $2.50 output, $0.625 cache writes, $0.05 cache
		// reads. The whole request is billed at the higher prices, as `calculateApiCost` does.
		longContextPricing: {
			thresholdTokens: 100_000,
			inputPriceMultiplier: 5,
			outputPriceMultiplier: 5,
			cacheWritesPriceMultiplier: 5,
			cacheReadsPriceMultiplier: 5,
		},
		// Non-default sampling values and an assistant prefill are rejected. Effort defaults to
		// `medium`, like Opus 5.5.
		thinkingBlocks: "preserved",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "medium",
		supportsReasoningBinary: true,
		thinkingOff: { type: "disabled", maxEffort: "high" },
		supportsTemperature: false,
		description:
			"Claude Haiku 5.5 is Anthropic's fastest and cheapest model, for high-volume, latency-sensitive work such as classification, extraction, routing and subagent tasks.",
	},
	"haiku-4-5": {
		maxTokens: 64_000,
		defaultMaxTokens: CLAUDE_DEFAULT_MAX_TOKENS,
		contextWindow: 200_000,
		supportsImages: true,
		...CLAUDE_STANDARD_IMAGES,
		supportsPromptCache: true,
		inputPrice: 1.0,
		outputPrice: 5.0,
		cacheWritesPrice: 1.25, // 5m cache writes
		cacheReadsPrice: 0.1, // cache hits / refreshes
		supportsReasoningBudget: true,
		thinkingBlocks: "signed",
		description:
			"Claude Haiku 4.5 delivers near-frontier intelligence at lightning speeds with extended thinking, vision, and multilingual support.",
	},
} as const satisfies Record<string, ModelInfo>

/**
 * A Claude record for the Anthropic and Vertex tables. Their handlers' SDKs send Anthropic API version
 * 2026-10-21, which rejects `temperature`, so the handlers send none and the settings hide the control.
 */
export function withoutTemperature<T extends ModelInfo>(info: T): T & { supportsTemperature: false } {
	return { ...info, supportsTemperature: false }
}

/** A copy of a model record without the named fields, for a platform that does not offer them. */
export function withoutFields<T extends object, K extends keyof T>(info: T, ...fields: K[]): Omit<T, K> {
	const copy = { ...info }
	for (const field of fields) {
		delete copy[field]
	}
	return copy
}
