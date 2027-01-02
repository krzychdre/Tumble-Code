import type { ModelInfo } from "../model.js"

import { claudeModels, withoutFields } from "./claude.js"

// https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html

export type BedrockModelId = keyof typeof bedrockModels

export const bedrockDefaultModelId: BedrockModelId = "anthropic.claude-opus-5-5"

// Info stand-in for a model id or custom ARN that is not in the table; the handler replaces its limits,
// images and caching with conservative values. It is a Claude model without effort levels that keeps
// temperature: the info of a newer Claude would drop temperature and add effort support for models
// (Mistral, imported models) that may not accept them.
export const bedrockUnknownModelStandInId: BedrockModelId = "anthropic.claude-haiku-4-5-20251001-v1:0"

// Priced stand-in for a prompt router until the router reports the model it invoked.
export const bedrockDefaultPromptRouterModelId: BedrockModelId = "anthropic.claude-sonnet-4-6"

// Bedrock prompt caching for Claude. The minimum prompt length before a cache point differs per model:
// https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
function claudeCachePoints(minTokensPerCachePoint: number) {
	return {
		minTokensPerCachePoint,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	} satisfies Partial<ModelInfo>
}

// Amazon Nova prompt caching: 1K tokens per cache point, cache writes are not billed.
const NOVA_CACHE_POINTS = {
	minTokensPerCachePoint: 1000,
	maxCachePoints: 4,
	cachableFields: ["system", "messages"],
} satisfies Partial<ModelInfo>

// Image limits. Claude's come with claudeModels. Nova supports up to 8,000x8,000 px
// (https://docs.aws.amazon.com/nova/latest/userguide/modalities-image.html, and the Nova 2 user guide's
// using-multimodal-models.html); Mistral Large 3 downscales past 1540x1540 px
// (https://docs.mistral.ai/capabilities/vision, FAQ).
const NOVA_IMAGES = { maxImageSide: 8000 } satisfies Partial<ModelInfo>
const MISTRAL_LARGE_3_IMAGES = { maxImageSide: 1540, maxImagePixels: 1540 * 1540 } satisfies Partial<ModelInfo>

// Checked on 2026-12-21 against the model cards (docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html),
// the model lifecycle pages and the AWS Price List API (offers AmazonBedrock and AmazonBedrockFoundationModels,
// us-east-1, Standard tier). A model with a Global cross-Region profile is priced at the Global rates; Bedrock
// bills in-Region and geo cross-Region requests for it 10% higher.
export const bedrockModels = {
	"anthropic.claude-sonnet-4-6": {
		...claudeModels["sonnet-4-6"],
		...claudeCachePoints(1024),
		maxTokens: 64_000, // Bedrock model card: 64K max output.
	},
	"amazon.nova-pro-v1:0": {
		maxTokens: 10_000,
		contextWindow: 300_000,
		supportsImages: true,
		...NOVA_IMAGES,
		supportsPromptCache: true,
		inputPrice: 0.8,
		outputPrice: 3.2,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.2,
		...NOVA_CACHE_POINTS,
	},
	"amazon.nova-lite-v1:0": {
		maxTokens: 10_000,
		contextWindow: 300_000,
		supportsImages: true,
		...NOVA_IMAGES,
		supportsPromptCache: true,
		inputPrice: 0.06,
		outputPrice: 0.24,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.015,
		...NOVA_CACHE_POINTS,
	},
	"amazon.nova-2-lite-v1:0": {
		maxTokens: 65_535,
		contextWindow: 1_000_000,
		supportsImages: true,
		...NOVA_IMAGES,
		supportsPromptCache: true,
		inputPrice: 0.3,
		outputPrice: 2.5,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.075,
		...NOVA_CACHE_POINTS,
		// Extended thinking is off unless a level is sent.
		supportsReasoningEffort: ["disable", "low", "medium", "high"],
		description: "Amazon Nova 2 Lite - Comparable to Claude Haiku 4.5",
	},
	"amazon.nova-micro-v1:0": {
		maxTokens: 10_000,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 0.035,
		outputPrice: 0.14,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.00875,
		...NOVA_CACHE_POINTS,
	},
	"amazon.ergo-1.0": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 1.0,
		outputPrice: 3.0,
		cacheWritesPrice: 1.25,
		cacheReadsPrice: 0.03,
		// Ergo takes cache points in the system prompt and the tools only, and the handler puts none in tools.
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system"],
	},
	"anthropic.claude-opus-4-6-v1": { ...claudeModels["opus-4-6"], ...claudeCachePoints(4096) },
	"anthropic.claude-opus-4-7": { ...claudeModels["opus-4-7"], ...claudeCachePoints(4096) },
	"anthropic.claude-opus-4-8": { ...claudeModels["opus-4-8"], ...claudeCachePoints(1024) },
	"anthropic.claude-opus-5-5": { ...claudeModels["opus-5-5"], ...claudeCachePoints(512) },
	"anthropic.claude-opus-5": { ...claudeModels["opus-5"], ...claudeCachePoints(512) },
	"anthropic.claude-sonnet-5-5": { ...claudeModels["sonnet-5-5"], ...claudeCachePoints(512) },
	"anthropic.claude-sonnet-5": { ...claudeModels["sonnet-5"], ...claudeCachePoints(1024) },
	"anthropic.claude-fable-5-2": { ...claudeModels["fable-5-2"], ...claudeCachePoints(512) },
	"anthropic.claude-fable-5-1": { ...claudeModels["fable-5-1"], ...claudeCachePoints(512) },
	"anthropic.claude-fable-5": { ...claudeModels["fable-5"], ...claudeCachePoints(512) },
	// The Mythos family is available only to organizations verified through Anthropic's verification
	// programs. Mythos 5 itself is served on bedrock-mantle only, which this handler does not call.
	"anthropic.claude-mythos-5-2": { ...claudeModels["mythos-5-2"], ...claudeCachePoints(512) },
	"anthropic.claude-mythos-5-1": { ...claudeModels["mythos-5-1"], ...claudeCachePoints(512) },
	"anthropic.claude-opus-4-5-20251101-v1:0": {
		...claudeModels["opus-4-5"],
		...claudeCachePoints(4096),
		description: "Claude Opus 4.5. Legacy: EOL on 2027-05-23; use Claude Opus 5.5 instead.",
		deprecated: true,
	},
	"anthropic.claude-haiku-5-5": { ...claudeModels["haiku-5-5"], ...claudeCachePoints(512) },
	"anthropic.claude-haiku-4-5-20251001-v1:0": {
		...withoutFields(claudeModels["haiku-4-5"], "description"),
		...claudeCachePoints(4096),
	},
	"openai.gpt-6.2-sol": {
		maxTokens: 128_000,
		contextWindow: 1_050_000,
		// Converse rejects images inside tool results; the message converter already replaces them with text.
		supportsImages: true,
		// Converse caches implicitly and rejects cache points, so the handler sends none; the cache prices
		// bill the cache tokens the usage reports.
		supportsPromptCache: false,
		supportsTemperature: false,
		inputPrice: 2.0,
		outputPrice: 10.0,
		cacheWritesPrice: 2.5,
		cacheReadsPrice: 0.1,
		// Above 272K input tokens the whole request bills at 2x input and cache, 1.5x output.
		longContextPricing: {
			thresholdTokens: 272_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 1.5,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
		description: "GPT-6.2 Sol - OpenAI's fast, versatile model for everyday work. Cross-region inference only.",
	},
	"openai.gpt-6.3-astra": {
		maxTokens: 130_000,
		contextWindow: 1_050_000,
		supportsImages: true,
		supportsPromptCache: false,
		supportsTemperature: false,
		inputPrice: 8.0,
		outputPrice: 40.0,
		cacheWritesPrice: 10.0,
		cacheReadsPrice: 0.4,
		longContextPricing: {
			thresholdTokens: 272_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 1.5,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
		description:
			"GPT-6.3 Astra - OpenAI's most capable model for the hardest projects. Cross-region inference only.",
	},
	"openai.gpt-6.2-astra": {
		maxTokens: 128_000,
		contextWindow: 1_050_000,
		supportsImages: true,
		supportsPromptCache: false,
		supportsTemperature: false,
		inputPrice: 8.0,
		outputPrice: 40.0,
		cacheWritesPrice: 10.0,
		cacheReadsPrice: 0.4,
		longContextPricing: {
			thresholdTokens: 272_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 1.5,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
		description: "GPT-6.2 Astra - The previous generation of GPT-6.3 Astra. Cross-region inference only.",
	},
	"xai.grok-4.7": {
		// Input and output share the 524,288-token window; this is the request cap of the xAI table.
		maxTokens: 65_536,
		contextWindow: 524_288,
		supportsImages: true,
		// Implicit caching only, like GPT-6.2 (no cache points; AWS publishes no cache write price).
		supportsPromptCache: false,
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheReadsPrice: 0.5,
		// Always reasons; "high" is the model's default.
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		description: "Grok 4.7 - xAI's frontier model for coding and agentic work. Cross-region inference only.",
	},
	"deepseek.r1-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 1.35,
		outputPrice: 5.4,
		description: "DeepSeek-R1. Legacy: EOL on 2027-03-30; use DeepSeek V3.2 instead.",
		deprecated: true,
	},
	"deepseek.v3.2": {
		maxTokens: 8192,
		contextWindow: 164_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.62,
		outputPrice: 1.85,
		description: "DeepSeek V3.2 - DeepSeek's successor to DeepSeek-R1",
	},
	"openai.gpt-oss-20b-1:0": {
		maxTokens: 16_384,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		supportsReasoningEffort: ["low", "medium", "high"],
		// The default of OpenAI's Chat Completions `reasoning_effort`, which these models take on Bedrock.
		reasoningEffort: "medium",
		inputPrice: 0.07,
		outputPrice: 0.3,
		description: "GPT-OSS 20B - Optimized for low latency and local/specialized use cases",
	},
	"openai.gpt-oss-120b-1:0": {
		maxTokens: 16_384,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		supportsReasoningEffort: ["low", "medium", "high"],
		// The default of OpenAI's Chat Completions `reasoning_effort`, which these models take on Bedrock.
		reasoningEffort: "medium",
		inputPrice: 0.15,
		outputPrice: 0.6,
		description: "GPT-OSS 120B - Production-ready, general-purpose, high-reasoning model",
	},
	"mistral.mistral-large-3-675b-instruct": {
		maxTokens: 32_768,
		contextWindow: 262_144,
		supportsImages: true,
		...MISTRAL_LARGE_3_IMAGES,
		supportsPromptCache: false,
		inputPrice: 0.5,
		outputPrice: 1.5,
		description: "Mistral Large 3 (675B) - Mistral AI's flagship multimodal model",
	},
	"nvidia.nemotron-super-3-120b": {
		maxTokens: 32_768,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 0.65,
		description: "NVIDIA Nemotron 3 Super 120B - NVIDIA's reasoning model for agentic work",
	},
	"meta.llama3-3-70b-instruct-v1:0": {
		maxTokens: 4096,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.72,
		outputPrice: 0.72,
		description: "Llama 3.3 Instruct (70B). Legacy: EOL on 2027-03-30.",
		deprecated: true,
	},
	"meta.llama3-1-70b-instruct-v1:0": {
		maxTokens: 4096,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.72,
		outputPrice: 0.72,
		description: "Llama 3.1 Instruct (70B). Legacy: EOL on 2027-03-30.",
		deprecated: true,
	},
	"meta.llama3-1-8b-instruct-v1:0": {
		maxTokens: 4096,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.22,
		outputPrice: 0.22,
		description: "Llama 3.1 Instruct (8B). Legacy: EOL on 2027-03-30.",
		deprecated: true,
	},
	"meta.llama3-70b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 8_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 2.65,
		outputPrice: 3.5,
		description: "Llama 3 Instruct (70B). Legacy: EOL on 2027-03-30.",
		deprecated: true,
	},
	"meta.llama3-8b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 8_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.3,
		outputPrice: 0.6,
		description: "Llama 3 Instruct (8B). Legacy: EOL on 2027-03-30.",
		deprecated: true,
	},
	"moonshot.kimi-k2-thinking": {
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		preserveReasoning: true,
		inputPrice: 0.6,
		outputPrice: 2.5,
		description: "Kimi K2 Thinking (1T parameter MoE model with 32B active parameters). Legacy: EOL on 2027-03-30.",
		deprecated: true,
	},
	"minimax.minimax-m2": {
		maxTokens: 8192,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: false,
		preserveReasoning: true,
		inputPrice: 0.3,
		outputPrice: 1.2,
		description:
			"MiniMax M2 (230B parameter MoE model with 10B active parameters). Legacy: EOL on 2027-03-30; use MiniMax M2.5 instead.",
		deprecated: true,
	},
	"minimax.minimax-m2.5": {
		maxTokens: 8192,
		contextWindow: 196_608,
		supportsImages: false,
		supportsPromptCache: false,
		preserveReasoning: true,
		inputPrice: 0.3,
		outputPrice: 1.2,
		description: "MiniMax M2.5 - Agent-native model that reasons efficiently",
	},
	"zai.glm-5.4": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		// Cache points through Converse are unverified for GLM; the cache prices bill the cache tokens the
		// usage reports.
		supportsPromptCache: false,
		// Always reasons; "max" is the model's default.
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "max",
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 1.75,
		cacheReadsPrice: 0.26,
	},
	"qwen.qwen3-235b-a22b-2507-v1:0": {
		maxTokens: 8192,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.22,
		outputPrice: 0.88,
		description: "Qwen3 235B A22B 2507 - Qwen's general-purpose MoE model (22B active parameters)",
	},
	"qwen.qwen3-next-80b-a3b": {
		maxTokens: 8192,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.14,
		outputPrice: 1.2,
		description: "Qwen3 Next 80B (MoE model with 3B active parameters)",
	},
	"qwen.qwen3-coder-next": {
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.5,
		outputPrice: 1.2,
		description: "Qwen3 Coder Next - Qwen's current coding model",
	},
	"qwen.qwen3-coder-480b-a35b-v1:0": {
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.45,
		outputPrice: 1.8,
		description:
			"Qwen3 Coder 480B (MoE model with 35B active parameters). Legacy: EOL on 2027-03-30; use Qwen3 Coder Next instead.",
		deprecated: true,
	},
} as const satisfies Record<string, ModelInfo>

export const BEDROCK_DEFAULT_TEMPERATURE = 0.3

export const BEDROCK_MAX_TOKENS = 4096

export const BEDROCK_DEFAULT_CONTEXT = 128_000

// Prefixes of the geographic cross-Region inference profile ids (`us.anthropic.claude-opus-5-5`).
export const BEDROCK_GEO_PREFIXES = ["us", "us-gov", "ca", "eu", "apac", "au", "jp", "in"] as const

export type BedrockGeoPrefix = (typeof BEDROCK_GEO_PREFIXES)[number]

export interface BedrockInferenceProfiles {
	/** Regions that serve the bare model id on bedrock-runtime (In-Region). */
	inRegion?: readonly string[]
	/** Geographic profiles and the source Regions that may call them; the first one listing a Region wins. */
	geo?: Partial<Record<BedrockGeoPrefix, readonly string[]>>
	/** A `global.` profile exists. */
	global?: true
}

const US = ["us-east-1", "us-east-2", "us-west-1", "us-west-2"]
const US_NO_CALIFORNIA = ["us-east-1", "us-east-2", "us-west-2"]
const CA = ["ca-central-1", "ca-west-1"]
const US_CA = [...US, ...CA]
const EU = [
	"eu-central-1",
	"eu-central-2",
	"eu-north-1",
	"eu-south-1",
	"eu-south-2",
	"eu-west-1",
	"eu-west-2",
	"eu-west-3",
]
// The EU profiles of the Nova models leave out Zurich and London; Nova 1 adds Tel Aviv as a source Region.
const NOVA_EU = ["eu-central-1", "eu-north-1", "eu-south-1", "eu-south-2", "eu-west-1", "eu-west-3"]
const NOVA_1_EU = [...NOVA_EU, "il-central-1"]
const NOVA_APAC = [
	"ap-east-2",
	"ap-northeast-1",
	"ap-northeast-2",
	"ap-south-1",
	"ap-southeast-1",
	"ap-southeast-2",
	"ap-southeast-3",
	"ap-southeast-4",
	"ap-southeast-5",
	"ap-southeast-7",
]
const AU = ["ap-southeast-2", "ap-southeast-4"]
const AU_NZ = [...AU, "ap-southeast-6"]
const JP = ["ap-northeast-1", "ap-northeast-3"]
const IN = ["ap-south-1", "ap-south-2"]
const US_GOV = ["us-gov-east-1", "us-gov-west-1"]
// In-Region Regions of GPT-OSS 20B/120B and Nemotron 3 Super.
const OPEN_WEIGHT_IN_REGION = [
	"us-east-1",
	"us-east-2",
	"us-west-2",
	"us-gov-west-1",
	"sa-east-1",
	"eu-central-1",
	"eu-north-1",
	"eu-south-1",
	"eu-west-1",
	"eu-west-2",
	"ap-northeast-1",
	"ap-northeast-2",
	"ap-south-1",
	"ap-southeast-1",
	"ap-southeast-2",
	"ap-southeast-3",
	"ap-southeast-4",
]

// Cross-Region inference profiles per model, from the "Regional availability" and "Programmatic access" sections
// of the model cards (docs.aws.amazon.com/bedrock/latest/userguide/model-card-*.html, checked 2026-12-21). A model
// missing here is served In-Region only, by its bare id. `ca` comes before `us`, so a Canadian Region keeps its data
// in Canada when the model has a CA profile.
export const BEDROCK_INFERENCE_PROFILES: Partial<Record<BedrockModelId, BedrockInferenceProfiles>> = {
	"anthropic.claude-sonnet-4-6": {
		inRegion: ["eu-west-2"],
		geo: { us: US_CA, eu: EU, au: AU_NZ, jp: JP },
		global: true,
	},
	"amazon.nova-pro-v1:0": {
		inRegion: ["us-east-1", "us-gov-west-1", "eu-west-2", "ap-southeast-2", "ap-southeast-3", "me-central-1"],
		geo: { us: US, eu: NOVA_1_EU, apac: [...NOVA_APAC, "me-central-1"] },
	},
	"amazon.nova-lite-v1:0": {
		inRegion: [
			"us-east-1",
			"us-east-2",
			"us-west-2",
			"us-gov-west-1",
			"eu-north-1",
			"eu-west-2",
			"ap-northeast-1",
			"ap-southeast-2",
			"ap-southeast-3",
			"me-central-1",
		],
		geo: { us: US, ca: CA, eu: NOVA_1_EU, apac: NOVA_APAC },
	},
	"amazon.nova-2-lite-v1:0": {
		geo: { us: US_CA, eu: NOVA_EU, jp: ["ap-northeast-1"] },
		global: true,
	},
	"amazon.nova-micro-v1:0": {
		inRegion: ["us-east-1", "us-gov-west-1", "eu-west-2", "ap-southeast-2"],
		geo: { us: US_NO_CALIFORNIA, eu: NOVA_1_EU },
	},
	"amazon.ergo-1.0": { geo: { us: US }, global: true },
	"anthropic.claude-opus-4-6-v1": { inRegion: ["eu-west-2"], geo: { us: US_CA, eu: EU, au: AU_NZ }, global: true },
	"anthropic.claude-opus-4-7": { geo: { us: US_CA, eu: EU, jp: JP, au: AU }, global: true },
	"anthropic.claude-opus-4-8": { geo: { us: US_CA, eu: EU, jp: JP, au: AU }, global: true },
	"anthropic.claude-opus-5-5": {
		inRegion: ["eu-west-2", "ap-northeast-2"],
		geo: { us: US_CA, eu: EU, au: AU, jp: JP },
		global: true,
	},
	"anthropic.claude-opus-5": {
		inRegion: ["ap-northeast-2"],
		geo: { us: US_CA, eu: EU, au: AU, in: IN },
		global: true,
	},
	"anthropic.claude-sonnet-5-5": {
		inRegion: ["eu-west-2"],
		geo: { ca: CA, us: US_CA, eu: EU, au: AU, jp: JP },
		global: true,
	},
	"anthropic.claude-sonnet-5": {
		inRegion: ["eu-west-2", "ap-northeast-2", "ap-southeast-1"],
		geo: { us: US_CA, eu: EU, au: AU, in: IN },
		global: true,
	},
	"anthropic.claude-fable-5-2": { geo: { us: US_CA }, global: true },
	"anthropic.claude-fable-5-1": { geo: { us: US_CA }, global: true },
	"anthropic.claude-fable-5": { geo: { us: US_CA }, global: true },
	"anthropic.claude-mythos-5-2": { geo: { us: US_CA }, global: true },
	"anthropic.claude-mythos-5-1": { geo: { us: US_CA }, global: true },
	"anthropic.claude-opus-4-5-20251101-v1:0": { geo: { us: [...US, "ca-central-1"], eu: EU }, global: true },
	"anthropic.claude-haiku-5-5": {
		inRegion: ["eu-west-2"],
		geo: { ca: CA, us: US_CA, eu: EU, au: AU, jp: JP, in: IN },
		global: true,
	},
	"anthropic.claude-haiku-4-5-20251001-v1:0": {
		geo: { us: [...US, "ca-central-1"], eu: EU, au: AU_NZ, jp: JP, in: IN },
		global: true,
	},
	"openai.gpt-6.2-sol": { geo: { us: US_CA }, global: true },
	"openai.gpt-6.3-astra": { geo: { us: US_CA }, global: true },
	"openai.gpt-6.2-astra": { geo: { us: US_CA }, global: true },
	"xai.grok-4.7": { geo: { us: US_CA }, global: true },
	"deepseek.r1-v1:0": { geo: { us: US_NO_CALIFORNIA } },
	"openai.gpt-oss-20b-1:0": { inRegion: OPEN_WEIGHT_IN_REGION, geo: { "us-gov": US_GOV } },
	"openai.gpt-oss-120b-1:0": { inRegion: OPEN_WEIGHT_IN_REGION, geo: { "us-gov": US_GOV } },
	"nvidia.nemotron-super-3-120b": { inRegion: OPEN_WEIGHT_IN_REGION, geo: { "us-gov": US_GOV } },
	"meta.llama3-3-70b-instruct-v1:0": { inRegion: ["us-east-2"], geo: { us: US_NO_CALIFORNIA } },
	"meta.llama3-1-70b-instruct-v1:0": { inRegion: ["us-west-2"], geo: { us: US_NO_CALIFORNIA } },
	"meta.llama3-1-8b-instruct-v1:0": { inRegion: ["us-west-2"], geo: { us: US_NO_CALIFORNIA } },
	"zai.glm-5.4": { geo: { us: US }, global: true },
}

// For a model id missing from bedrockModels: the geography guessed from the Region name, used when the user enables
// cross-Region inference. More specific patterns first.
export const BEDROCK_REGION_NAME_GEO_PREFIXES: Array<[string, BedrockGeoPrefix]> = [
	["ap-southeast-2", "au"],
	["ap-southeast-4", "au"],
	["ap-northeast-", "jp"],
	["us-gov-", "us-gov"],
	["us-", "us"],
	["eu-", "eu"],
	["ap-", "apac"],
	["ca-", "ca"],
]

// Amazon Bedrock supported regions for the regions dropdown
// Based on official AWS documentation
export const BEDROCK_REGIONS = [
	{ value: "us-east-1", label: "us-east-1" },
	{ value: "us-east-2", label: "us-east-2" },
	{ value: "us-west-1", label: "us-west-1" },
	{ value: "us-west-2", label: "us-west-2" },
	{ value: "ap-northeast-1", label: "ap-northeast-1" },
	{ value: "ap-northeast-2", label: "ap-northeast-2" },
	{ value: "ap-northeast-3", label: "ap-northeast-3" },
	{ value: "ap-south-1", label: "ap-south-1" },
	{ value: "ap-south-2", label: "ap-south-2" },
	{ value: "ap-southeast-1", label: "ap-southeast-1" },
	{ value: "ap-southeast-2", label: "ap-southeast-2" },
	{ value: "ap-east-1", label: "ap-east-1" },
	{ value: "ap-east-2", label: "ap-east-2" },
	{ value: "ap-southeast-3", label: "ap-southeast-3" },
	{ value: "ap-southeast-4", label: "ap-southeast-4" },
	{ value: "ap-southeast-5", label: "ap-southeast-5" },
	{ value: "ap-southeast-6", label: "ap-southeast-6" },
	{ value: "ap-southeast-7", label: "ap-southeast-7" },
	{ value: "eu-central-1", label: "eu-central-1" },
	{ value: "eu-central-2", label: "eu-central-2" },
	{ value: "eu-west-1", label: "eu-west-1" },
	{ value: "eu-west-2", label: "eu-west-2" },
	{ value: "eu-west-3", label: "eu-west-3" },
	{ value: "eu-north-1", label: "eu-north-1" },
	{ value: "eu-south-1", label: "eu-south-1" },
	{ value: "eu-south-2", label: "eu-south-2" },
	{ value: "ca-central-1", label: "ca-central-1" },
	{ value: "ca-west-1", label: "ca-west-1" },
	{ value: "il-central-1", label: "il-central-1" },
	{ value: "me-central-1", label: "me-central-1" },
	{ value: "sa-east-1", label: "sa-east-1" },
	{ value: "us-gov-east-1", label: "us-gov-east-1" },
	{ value: "us-gov-west-1", label: "us-gov-west-1" },
].sort((a, b) => a.value.localeCompare(b.value))

// The additionalModelRequestFields member that carries a non-Claude model's reasoning level.
export type BedrockReasoningField = "reasoningConfig" | "reasoning_effort"

// How the non-Claude models with documented reasoning controls take the level chosen in the settings (their
// `supportsReasoningEffort`). Claude models use thinking and output_config instead.
// Nova 2: docs.aws.amazon.com/nova/latest/nova2-userguide/extended-thinking.html (`reasoningConfig`).
// GPT-OSS: the OpenAI request body page sends Chat Completions fields (`reasoning_effort`) in
// additionalModelRequestFields. GLM 5.4: model card, "Converse API: `reasoning_effort` in additionalModelRequestFields".
// Grok 4.7: AWS launch post, `additionalModelRequestFields={"reasoning_effort": "xhigh"}` on Converse.
export const BEDROCK_REASONING_REQUESTS: Partial<Record<BedrockModelId, BedrockReasoningField>> = {
	"amazon.nova-2-lite-v1:0": "reasoningConfig",
	"openai.gpt-oss-20b-1:0": "reasoning_effort",
	"openai.gpt-oss-120b-1:0": "reasoning_effort",
	"zai.glm-5.4": "reasoning_effort",
	"xai.grok-4.7": "reasoning_effort",
}

// Amazon Bedrock Service Tier types
export type BedrockServiceTier = "STANDARD" | "FLEX" | "PRIORITY"

// Models whose card lists the Priority and Flex tiers and whose prices the price list carries.
// https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html
// Grok 4.7 is left out: it serves those tiers on other APIs, but Converse accepts Standard only.
export const BEDROCK_SERVICE_TIER_MODEL_IDS = [
	"amazon.nova-2-lite-v1:0",
	"amazon.nova-pro-v1:0",
	"deepseek.v3.2",
	"qwen.qwen3-next-80b-a3b",
	"qwen.qwen3-coder-480b-a35b-v1:0",
	"qwen.qwen3-235b-a22b-2507-v1:0",
	"openai.gpt-oss-20b-1:0",
	"openai.gpt-oss-120b-1:0",
	"minimax.minimax-m2",
	"minimax.minimax-m2.5",
	"moonshot.kimi-k2-thinking",
	"mistral.mistral-large-3-675b-instruct",
	"nvidia.nemotron-super-3-120b",
	"zai.glm-5.4",
] as const

// Service tier pricing multipliers
export const BEDROCK_SERVICE_TIER_PRICING = {
	STANDARD: 1.0, // Base price
	FLEX: 0.5, // 50% discount from standard
	PRIORITY: 1.75, // 75% premium over standard
} as const
