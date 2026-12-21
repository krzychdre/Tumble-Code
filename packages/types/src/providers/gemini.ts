import type { ModelInfo } from "../model.js"

// https://ai.google.dev/gemini-api/docs/models/gemini
// Thinking levels and their defaults (`reasoningEffort`) follow the "Controlling thinking" table of
// https://ai.google.dev/gemini-api/docs/thinking, which documents only `thinking_level`.
export type GeminiModelId = keyof typeof geminiModels

export const geminiDefaultModelId: GeminiModelId = "gemini-4-carbon"

// The 3.8 and 3.6 Flash launch prices ($0.75 / $3.75, cache $0.075) run through
// 2026-12-31; the standard $1.50 / $7.50 (cache $0.15) is recorded here.
const gemini38FlashInfo = {
	maxTokens: 65_536,
	contextWindow: 1_048_576,
	supportsImages: true,
	supportsPromptCache: true,
	// From 3.6 Flash and 3.5 Flash-Lite on, temperature, top_p and top_k are ignored (a 400 in later generations).
	supportsTemperature: false,
	supportsReasoningEffort: ["low", "medium", "high"],
	reasoningEffort: "medium",
	inputPrice: 1.5,
	outputPrice: 7.5,
	cacheReadsPrice: 0.15,
	supportsReasoningBudget: false,
	description:
		"Google's Gemini 3.8 Flash model. Launch pricing of $0.75 / $3.75 runs through 2026-12-31; the listed prices are the standard rates.",
} as const satisfies ModelInfo

const gemini36FlashInfo = {
	maxTokens: 65_536,
	contextWindow: 1_048_576,
	supportsImages: true,
	supportsPromptCache: true,
	// From 3.6 Flash and 3.5 Flash-Lite on, temperature, top_p and top_k are ignored (a 400 in later generations).
	supportsTemperature: false,
	supportsReasoningEffort: ["minimal", "low", "medium", "high"],
	reasoningEffort: "medium",
	inputPrice: 1.5,
	outputPrice: 7.5,
	cacheReadsPrice: 0.15,
	supportsReasoningBudget: false,
	description:
		"Gemini 3.6 Flash. Launch pricing of $0.75 / $3.75 runs through 2026-12-31; the listed prices are the standard rates.",
} as const satisfies ModelInfo

const gemini35FlashLiteInfo = {
	maxTokens: 65_536,
	contextWindow: 1_048_576,
	supportsImages: true,
	supportsPromptCache: true,
	// From 3.6 Flash and 3.5 Flash-Lite on, temperature, top_p and top_k are ignored (a 400 in later generations).
	supportsTemperature: false,
	supportsReasoningEffort: ["minimal", "low", "medium", "high"],
	reasoningEffort: "minimal",
	inputPrice: 0.3,
	outputPrice: 2.5,
	cacheReadsPrice: 0.03,
	supportsReasoningBudget: false,
	description: "Gemini 3.5 Flash-Lite, a cost-efficient model in the stable Gemini 3 line.",
} as const satisfies ModelInfo

const gemini3FlashPreviewInfo = {
	maxTokens: 65_536,
	contextWindow: 1_048_576,
	supportsImages: true,
	supportsPromptCache: true,
	supportsReasoningEffort: ["minimal", "low", "medium", "high"],
	reasoningEffort: "high",
	supportsTemperature: true,
	defaultTemperature: 1,
	inputPrice: 0.5,
	outputPrice: 3.0,
	cacheReadsPrice: 0.05,
} as const satisfies ModelInfo

export const geminiModels = {
	// Gemini context caching bills cache storage per 1M tokens per hour and has no
	// per-token cache write price, so the entries carry no cacheWritesPrice.
	"gemini-4-carbon": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		// Gemini 4 ignores temperature, top_p and top_k (out-of-range values are a 400).
		supportsTemperature: false,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 4.0,
		outputPrice: 20.0,
		cacheReadsPrice: 0.2,
		supportsReasoningBudget: false,
		description: "Google's flagship Gemini 4 Carbon reasoning model.",
	},
	"gemini-4-neon": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsTemperature: false,
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheReadsPrice: 0.15,
		supportsReasoningBudget: false,
		description:
			"Google's Gemini 4 Neon model, frontier-level intelligence with fast end-to-end task completion for software engineering and agentic work.",
	},
	"gemini-helium": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsTemperature: false,
		supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		inputPrice: 1.5,
		outputPrice: 7.5,
		cacheReadsPrice: 0.075,
		supportsReasoningBudget: false,
		description:
			"Google's Gemini Helium model in the Gemini 4 line, built for speed and efficiency in high-volume workloads, parallel subagents and everyday tasks.",
	},
	"gemini-4-hydrogen": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsTemperature: false,
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		inputPrice: 1.5,
		outputPrice: 7.5,
		cacheReadsPrice: 0.075,
		supportsReasoningBudget: false,
		description: "Google's Gemini 4 Hydrogen model, the cost-efficient member of the Gemini 4 line.",
	},
	"gemini-4-argon": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsTemperature: false,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 4.0,
		outputPrice: 20.0,
		cacheReadsPrice: 0.2,
		supportsReasoningBudget: false,
		description:
			"Gemini 4 Argon. From 2026-12-15 the Gemini API routes requests to Gemini 4 Carbon at the same rates; use gemini-4-carbon.",
		deprecated: true,
	},
	// Google currently ships no stable Gemini 3.x Pro: the Pro line exists only
	// as `gemini-3.1-pro-preview`, and the whole stable Gemini 3 offering is
	// Flash and Flash-Lite.
	"gemini-3.8-flash": gemini38FlashInfo,
	"gemini-3.6-flash": gemini36FlashInfo,
	// The Gemini API no longer lists 3.7 and 3.5 Flash but keeps the endpoints
	// and routes them to 3.8 and 3.6 Flash, which serve and bill the requests.
	"gemini-3.7-flash": {
		...gemini38FlashInfo,
		description:
			"Gemini 3.7 Flash. The Gemini API routes requests to Gemini 3.8 Flash and bills them at its rates; use gemini-3.8-flash.",
		deprecated: true,
	},
	"gemini-3.5-flash": {
		...gemini36FlashInfo,
		description:
			"Gemini 3.5 Flash. The Gemini API routes requests to Gemini 3.6 Flash and bills them at its rates; use gemini-3.6-flash.",
		deprecated: true,
	},
	"gemini-3.5-flash-lite": gemini35FlashLiteInfo,
	"gemini-3.1-flash-lite": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "minimal",
		inputPrice: 0.25,
		outputPrice: 1.5,
		cacheReadsPrice: 0.025,
		supportsReasoningBudget: false,
		description: "Gemini 3.1 Flash-Lite. The Gemini API shuts it down on 2027-05-07; use gemini-3.5-flash-lite.",
		deprecated: true,
	},
	"gemini-3.1-pro-preview": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "high",

		supportsTemperature: true,
		defaultTemperature: 1,
		inputPrice: 4.0,
		outputPrice: 18.0,
		cacheReadsPrice: 0.4,
		tiers: [
			{
				contextWindow: 200_000,
				inputPrice: 2.0,
				outputPrice: 12.0,
				cacheReadsPrice: 0.2,
			},
			{
				contextWindow: Infinity,
				inputPrice: 4.0,
				outputPrice: 18.0,
				cacheReadsPrice: 0.4,
			},
		],
	},
	"gemini-3.1-pro-preview-customtools": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "high",

		supportsTemperature: true,
		defaultTemperature: 1,
		inputPrice: 4.0,
		outputPrice: 18.0,
		cacheReadsPrice: 0.4,
		tiers: [
			{
				contextWindow: 200_000,
				inputPrice: 2.0,
				outputPrice: 12.0,
				cacheReadsPrice: 0.2,
			},
			{
				contextWindow: Infinity,
				inputPrice: 4.0,
				outputPrice: 18.0,
				cacheReadsPrice: 0.4,
			},
		],
	},
	"gemini-3-flash-preview": gemini3FlashPreviewInfo,
	// From 2026-12-01 the Gemini API routes the deprecated 2.5 Pro and 2.5 Flash
	// to 3.8 Flash and 3.5 Flash-Lite, which serve and bill the requests.
	"gemini-2.5-pro": {
		...gemini38FlashInfo,
		description:
			"Gemini 2.5 Pro. From 2026-12-01 the Gemini API routes requests to Gemini 3.8 Flash and bills them at its rates; use gemini-3.8-flash.",
		deprecated: true,
	},

	// The last switch of the alias the changelog documents (2026-01-21) is to gemini-3-flash-preview.
	"gemini-flash-latest": {
		...gemini3FlashPreviewInfo,
		description: "Alias of the latest Gemini Flash release, currently gemini-3-flash-preview.",
	},
	"gemini-2.5-flash": {
		...gemini35FlashLiteInfo,
		// 2.5 Flash takes no `minimal`; 3.5 Flash-Lite, which serves the id from 2026-12-01, takes these too.
		// Google names no default level for 2.5 Flash ("On"), so the middle one is chosen.
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		description:
			"Gemini 2.5 Flash. From 2026-12-01 the Gemini API routes requests to Gemini 3.5 Flash-Lite and bills them at its rates; use gemini-3.5-flash-lite.",
		deprecated: true,
	},

	// Google documents no current target for this alias. The levels are the ones every current
	// Flash-Lite model (2.5, 3.1, 3.5) takes; the prices are 2.5 Flash-Lite's.
	"gemini-flash-lite-latest": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "low",
		inputPrice: 0.1,
		outputPrice: 0.4,
		cacheReadsPrice: 0.01,
		supportsReasoningBudget: false,
	},
} as const satisfies Record<string, ModelInfo>
