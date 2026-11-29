import type { ModelInfo } from "../model.js"

import { claudeModels, withoutFields } from "./claude.js"

// https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html

export type BedrockModelId = keyof typeof bedrockModels

export const bedrockDefaultModelId: BedrockModelId = "anthropic.claude-opus-5-5"

// Info stand-in for a model id or custom ARN that is not in the table, before the handler's guess from
// the model family. It is a Claude model without effort levels that keeps temperature: the info of a
// newer Claude would drop temperature and add effort support for models (Mistral, imported models) that
// may not accept them.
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

// Checked on 2026-11-29 against the model cards (docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html),
// the model lifecycle pages and the AWS Price List API (offers AmazonBedrock and AmazonBedrockFoundationModels,
// us-east-1, Standard tier). Claude, GPT and Grok prices are the Global cross-Region rates; Bedrock bills
// in-Region and geo cross-Region requests for them 10% higher.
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
		supportsPromptCache: true,
		inputPrice: 0.8,
		outputPrice: 3.2,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.2,
		...NOVA_CACHE_POINTS,
	},
	"amazon.nova-pro-latency-optimized-v1:0": {
		maxTokens: 5000,
		contextWindow: 300_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 1.0,
		outputPrice: 4.0,
		description: "Amazon Nova Pro with latency optimized inference",
	},
	"amazon.nova-lite-v1:0": {
		maxTokens: 10_000,
		contextWindow: 300_000,
		supportsImages: true,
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
		supportsPromptCache: true,
		inputPrice: 0.33,
		outputPrice: 2.75,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.0825,
		...NOVA_CACHE_POINTS,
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
	"anthropic.claude-opus-4-20250514-v1:0": { ...claudeModels["opus-4"], ...claudeCachePoints(1024) },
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
		description:
			"GPT-6.2 Astra - OpenAI's most capable model for the hardest projects. Cross-region inference only.",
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
		inputPrice: 0.07,
		outputPrice: 0.3,
		description: "GPT-OSS 20B - Optimized for low latency and local/specialized use cases",
	},
	"openai.gpt-oss-120b-1:0": {
		maxTokens: 16_384,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 0.6,
		description: "GPT-OSS 120B - Production-ready, general-purpose, high-reasoning model",
	},
	"mistral.mistral-large-3-675b-instruct": {
		maxTokens: 32_768,
		contextWindow: 262_144,
		supportsImages: true,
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
	"meta.llama3-1-70b-instruct-latency-optimized-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.9,
		outputPrice: 0.9,
		description: "Llama 3.1 Instruct (70B) (w/ latency optimized inference)",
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
	"amazon.titan-text-lite-v1:0": {
		maxTokens: 4096,
		contextWindow: 8_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 0.2,
		description: "Amazon Titan Text Lite",
	},
	"amazon.titan-text-express-v1:0": {
		maxTokens: 8192,
		contextWindow: 8_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.2,
		outputPrice: 0.6,
		description: "Amazon Titan Text Express",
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

// Amazon Bedrock Inference Profile mapping based on official documentation
// https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html
// This mapping is pre-ordered by pattern length (descending) to ensure more specific patterns match first
export const AWS_INFERENCE_PROFILE_MAPPING: Array<[string, string]> = [
	// Australia regions (Sydney and Melbourne) → au. inference profile (most specific - 14 chars)
	["ap-southeast-2", "au."],
	["ap-southeast-4", "au."],
	// Japan regions (Tokyo and Osaka) → jp. inference profile (13 chars)
	["ap-northeast-", "jp."],
	// US Government Cloud → ug. inference profile (7 chars)
	["us-gov-", "ug."],
	// Americas regions → us. inference profile (3 chars)
	["us-", "us."],
	// Europe regions → eu. inference profile (3 chars)
	["eu-", "eu."],
	// Asia Pacific regions → apac. inference profile (3 chars)
	["ap-", "apac."],
	// Canada regions → ca. inference profile (3 chars)
	["ca-", "ca."],
	// South America regions → sa. inference profile (3 chars)
	["sa-", "sa."],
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
	{ value: "eu-central-1", label: "eu-central-1" },
	{ value: "eu-central-2", label: "eu-central-2" },
	{ value: "eu-west-1", label: "eu-west-1" },
	{ value: "eu-west-2", label: "eu-west-2" },
	{ value: "eu-west-3", label: "eu-west-3" },
	{ value: "eu-north-1", label: "eu-north-1" },
	{ value: "eu-south-1", label: "eu-south-1" },
	{ value: "eu-south-2", label: "eu-south-2" },
	{ value: "ca-central-1", label: "ca-central-1" },
	{ value: "sa-east-1", label: "sa-east-1" },
	{ value: "us-gov-east-1", label: "us-gov-east-1" },
	{ value: "us-gov-west-1", label: "us-gov-west-1" },
].sort((a, b) => a.value.localeCompare(b.value))

// Models with a global cross-Region inference profile ("global." prefix), per their model cards.
export const BEDROCK_GLOBAL_INFERENCE_MODEL_IDS = [
	"anthropic.claude-sonnet-4-6",
	"anthropic.claude-haiku-4-5-20251001-v1:0",
	"anthropic.claude-opus-4-5-20251101-v1:0",
	"anthropic.claude-opus-4-6-v1",
	"anthropic.claude-opus-4-7",
	"anthropic.claude-opus-4-8",
	"anthropic.claude-sonnet-5-5",
	"anthropic.claude-sonnet-5",
	"anthropic.claude-opus-5",
	"anthropic.claude-opus-5-5",
	"anthropic.claude-fable-5-2",
	"anthropic.claude-fable-5-1",
	"anthropic.claude-fable-5",
	"anthropic.claude-mythos-5-2",
	"anthropic.claude-mythos-5-1",
	"anthropic.claude-haiku-5-5",
	"amazon.nova-2-lite-v1:0",
	"openai.gpt-6.2-sol",
	"openai.gpt-6.2-astra",
	"xai.grok-4.7",
] as const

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
] as const

// Service tier pricing multipliers
export const BEDROCK_SERVICE_TIER_PRICING = {
	STANDARD: 1.0, // Base price
	FLEX: 0.5, // 50% discount from standard
	PRIORITY: 1.75, // 75% premium over standard
} as const
