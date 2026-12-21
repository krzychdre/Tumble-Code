import type { ModelInfo } from "../model.js"

// https://docs.mistral.ai/models
// https://docs.mistral.ai/inference/pricing
// https://docs.mistral.ai/inference/model-lifecycle
export type MistralModelId = keyof typeof mistralModels

export const mistralDefaultModelId: MistralModelId = "mistral-small-latest"

// Mistral retired the separate Devstral (coding) and Magistral (reasoning)
// families; Mistral Small 4 is the hybrid successor that folds instruct,
// reasoning and coding into a single model. The Pixtral line is gone too, as
// vision is now built into the general-purpose models.
//
// `-latest` aliases silently roll onto newer versions along with their pricing,
// so the dated IDs are listed alongside them for anyone who needs to pin.
//
// Output: the model cards give no output limit for Mistral's own models before
// Mistral 5 (`maxOutputTokens: null`); the API only requires that "the token count
// of your prompt plus `max_tokens` cannot exceed the model's context length". Their
// maxTokens is therefore the context window, and getModelMaxOutputTokens clamps
// what is requested and reserved to 20% of it. Mistral 5 and the third-party models
// carry the limit their cards state.
//
// Caching is automatic; "cached prompt tokens are billed at 10% of the model's
// standard input token price, unless the pricing page lists a different cached
// input price for that model" (prompt caching page). cacheReadsPrice is the
// pricing page's cached price where it lists one, 10% of input otherwise.
// https://docs.mistral.ai/inference/conversations/advanced/prompt-caching
//
// Reasoning models get their thinking back in later turns (preserveReasoning):
// "always replay the full assistant message (including ThinkChunk)". Effort
// levels per model are those of the reasoning page.
// https://docs.mistral.ai/inference/conversations/reasoning
//
// Images (https://docs.mistral.ai/capabilities/vision, FAQ): over 10000x10000 px is an error; Ministral 3
// downscales past 1540x1540 px. The FAQ gives no own limit for Large 4, Medium 3.5 and Small 4, nor any
// for the third-party models.
const MISTRAL_IMAGES = { maxImageSide: 10_000 } satisfies Partial<ModelInfo>
const MINISTRAL_3_IMAGES = { maxImageSide: 1540, maxImagePixels: 1540 * 1540 } satisfies Partial<ModelInfo>

// `mistral-large-latest` and `mistral-large-4` both resolve to Mistral Large 4
// (v26.10). It always reasons; without reasoning_effort the API uses high.
const mistralLarge4Info = {
	maxTokens: 1_000_000,
	contextWindow: 1_000_000,
	supportsImages: true,
	...MISTRAL_IMAGES,
	supportsPromptCache: true,
	supportsReasoningEffort: ["low", "medium", "high"],
	reasoningEffort: "high",
	preserveReasoning: true,
	inputPrice: 0.7,
	outputPrice: 2.1,
	cacheReadsPrice: 0.07,
	description: "Mistral Large 4 (v26.10), Mistral's multimodal flagship with a 1M context window.",
} as const satisfies ModelInfo

// Mistral Small 4 and Medium 3.5 take none or high; Mistral recommends high for
// agentic and code use and temperature 0.7 with it (Hugging Face model cards).
const noneOrHighReasoning = {
	supportsReasoningEffort: ["none", "high"],
	reasoningEffort: "high",
	preserveReasoning: true,
	defaultTemperature: 0.7,
} as const satisfies Partial<ModelInfo>

// Mistral 5 Flash and Nano take low, high or max, default high (Hugging Face model
// cards mistralai/NemoChonk-Flash-422B-A24B-Preview and NemoChonk-Nano-95B-A7B-Preview).
const mistral5Reasoning = {
	supportsReasoningEffort: ["low", "high", "max"],
	reasoningEffort: "high",
	preserveReasoning: true,
} as const satisfies Partial<ModelInfo>

// GLM 5.3 always reasons and takes low, high or max; Z.ai's default is max.
// https://docs.z.ai/guides/llm/glm-5.3
const glm53Reasoning = {
	supportsReasoningEffort: ["low", "high", "max"],
	reasoningEffort: "max",
	preserveReasoning: true,
} as const satisfies Partial<ModelInfo>

export const mistralModels = {
	// Deprecated on 2026-10-31, retires on 2027-04-30 (model card).
	"mistral-medium-latest": {
		maxTokens: 256_000,
		contextWindow: 256_000,
		supportsImages: true,
		...MISTRAL_IMAGES,
		supportsPromptCache: true,
		...noneOrHighReasoning,
		inputPrice: 1.5,
		outputPrice: 7.5,
		cacheReadsPrice: 0.15,
		description:
			"Mistral Medium 3.5 (v26.04), Mistral's multimodal mid-tier model. Deprecated on 2026-10-31, retiring on 2027-04-30; use mistral-large-latest.",
		deprecated: true,
	},
	"mistral-large-4": mistralLarge4Info,
	"mistral-small-latest": {
		maxTokens: 256_000,
		contextWindow: 256_000,
		supportsImages: true,
		...MISTRAL_IMAGES,
		supportsPromptCache: true,
		...noneOrHighReasoning,
		inputPrice: 0.15,
		outputPrice: 0.6,
		cacheReadsPrice: 0.015,
		description:
			"Mistral Small 4 (v26.03), a hybrid model combining instruct, reasoning and coding, and the successor to the retired Devstral and Magistral families.",
	},
	"mistral-large-latest": mistralLarge4Info,
	"mistral-5-flash": {
		maxTokens: 256_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		...MISTRAL_IMAGES,
		supportsPromptCache: true,
		...mistral5Reasoning,
		inputPrice: 0.21,
		outputPrice: 0.6,
		cacheReadsPrice: 0.025,
		description:
			"Mistral 5 Flash (v5.0), an open-weight mixture-of-experts model for agentic and coding work with a 1M context window, in public preview.",
	},
	"mistral-5-nano": {
		maxTokens: 256_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		...MISTRAL_IMAGES,
		supportsPromptCache: true,
		...mistral5Reasoning,
		inputPrice: 0.105,
		outputPrice: 0.3,
		cacheReadsPrice: 0.0125,
		description:
			"Mistral 5 Nano (v5.0), a compact open-weight mixture-of-experts model for high-volume, cost-sensitive work with a 1M context window, in public preview.",
	},
	"ministral-14b-latest": {
		maxTokens: 256_000,
		contextWindow: 256_000,
		supportsImages: true,
		...MINISTRAL_3_IMAGES,
		supportsPromptCache: true,
		inputPrice: 0.2,
		outputPrice: 0.2,
		cacheReadsPrice: 0.02,
		description: "Ministral 3 14B (v25.12), the largest of the Ministral 3 edge models.",
	},
	"ministral-8b-latest": {
		maxTokens: 256_000,
		contextWindow: 256_000,
		supportsImages: true,
		...MINISTRAL_3_IMAGES,
		supportsPromptCache: true,
		inputPrice: 0.15,
		outputPrice: 0.15,
		cacheReadsPrice: 0.015,
		description: "Ministral 3 8B (v25.12).",
	},
	"ministral-3b-latest": {
		maxTokens: 256_000,
		contextWindow: 256_000,
		supportsImages: true,
		...MINISTRAL_3_IMAGES,
		supportsPromptCache: true,
		inputPrice: 0.1,
		outputPrice: 0.1,
		cacheReadsPrice: 0.01,
		description: "Ministral 3 3B (v25.12), the smallest of the Ministral 3 edge models.",
	},
	"codestral-latest": {
		maxTokens: 128_000,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 0.3,
		outputPrice: 0.9,
		cacheReadsPrice: 0.03,
		description:
			"Codestral (v25.08), Mistral's dedicated code model. Deprecated on 2026-11-30, retiring on 2026-12-31 with no named replacement; use mistral-small-latest.",
		deprecated: true,
	},
	"zai-glm-5-3": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		...glm53Reasoning,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheReadsPrice: 0.14,
		description: "Z.ai GLM 5.3, a text-only third-party model served through Mistral's platform.",
	},
	// Reasons, but the reasoning page lists no reasoning_effort for it. The card text says it takes
	// images, its record lists text input only.
	"zai-glm-5-4": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		preserveReasoning: true,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheReadsPrice: 0.18,
		description: "Z.ai GLM 5.4, a text-only third-party model served through Mistral's platform.",
	},
	"zai-glm-5-3-flash": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		...glm53Reasoning,
		inputPrice: 0.15,
		outputPrice: 0.5,
		cacheReadsPrice: 0.03,
		description: "Z.ai GLM 5.3 Flash, a fast multimodal third-party model served through Mistral's platform.",
	},
	// Reasons, but the reasoning page lists no reasoning_effort for it.
	"deepseek-v4-1-flash-1017": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		preserveReasoning: true,
		inputPrice: 0.3,
		outputPrice: 1.2,
		cacheReadsPrice: 0.007,
		description:
			"DeepSeek V4.1 Flash (1017 snapshot), a third-party model with text and image inputs served through Mistral's platform, in public preview.",
	},
} as const satisfies Record<string, ModelInfo>

export const MISTRAL_DEFAULT_TEMPERATURE = 1
