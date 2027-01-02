import type { ModelInfo } from "../model.js"

import { claudeModels, withoutFields, withoutTemperature } from "./claude.js"
import { geminiModels } from "./gemini.js"

// https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-claude
export type VertexModelId = keyof typeof vertexModels

export const vertexDefaultModelId: VertexModelId = "claude-opus-5-5"

// Info stand-ins for a model id that is not in the table, one per handler (see `vertexModelFamily`).
// An unknown Claude id gets Claude Haiku 5.5's limits without its effort, thinking or pricing fields,
// which a Claude we know nothing about may reject or bill differently. An unknown Gemini (or open) id
// gets Gemini 3.1 Pro's limits without its pricing fields: Vertex serves no Gemini older than 3 any
// more, and its default thinking level `high` is one every Gemini 3 model accepts.
export const vertexUnknownClaudeModelInfo: ModelInfo = withoutTemperature(
	withoutFields(
		claudeModels["haiku-5-5"],
		"supportsReasoningEffort",
		"reasoningEffort",
		"supportsReasoningBinary",
		"thinkingOff",
		"thinkingBlocks",
		"description",
		"inputPrice",
		"outputPrice",
		"cacheWritesPrice",
		"cacheReadsPrice",
		"longContextPricing",
	),
)
export const vertexUnknownGeminiModelStandInId: VertexModelId = "gemini-3.1-pro-preview"

export const vertexModels = {
	"gemini-4-carbon": { ...geminiModels["gemini-4-carbon"] },
	"gemini-4-neon": { ...geminiModels["gemini-4-neon"] },
	"gemini-helium": { ...geminiModels["gemini-helium"] },
	"gemini-4-hydrogen": { ...geminiModels["gemini-4-hydrogen"] },
	"gemini-4-argon": {
		...geminiModels["gemini-4-argon"],
		description:
			"Google's efficient Gemini 4 frontier reasoning model, with faster responses and lower token spend per turn than Carbon. Vertex AI serves it until 2027-10-13 or later.",
		deprecated: false,
	},
	"gemini-3.8-flash": { ...geminiModels["gemini-3.8-flash"] },
	// 3.7 Flash has 3.8 Flash's limits, prices and thinking levels (no `minimal`) and takes no temperature.
	"gemini-3.7-flash": {
		...geminiModels["gemini-3.8-flash"],
		description:
			"Gemini 3.7 Flash. Launch pricing of $0.75 / $3.75 runs through 2026-12-31. Vertex AI retires it on 2027-01-28; use gemini-4-hydrogen.",
		deprecated: true,
	},
	"gemini-3.6-flash": {
		...geminiModels["gemini-3.6-flash"],
		description:
			"Gemini 3.6 Flash. Launch pricing of $0.75 / $3.75 runs through 2026-12-31. Vertex AI retires it on 2027-01-28; use gemini-4-hydrogen.",
		deprecated: true,
	},
	// Vertex serves the model itself; the Gemini API routes this id to 3.6 Flash.
	"gemini-3.5-flash": {
		maxTokens: 65_536,
		contextWindow: 1_048_576,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 1.5,
		outputPrice: 9.0,
		cacheReadsPrice: 0.15,
		supportsReasoningBudget: false,
		description: "Gemini 3.5 Flash. Vertex AI serves it until 2027-05-19 or later.",
	},
	"gemini-3.5-flash-lite": { ...geminiModels["gemini-3.5-flash-lite"] },
	"gemini-3.1-flash-lite": {
		...geminiModels["gemini-3.1-flash-lite"],
		description:
			"Gemini 3.1 Flash-Lite, the cheapest model in the stable Gemini 3 line. Vertex AI serves it until 2027-05-07 or later.",
		deprecated: false,
	},
	"gemini-3.1-pro-preview": { ...geminiModels["gemini-3.1-pro-preview"] },
	"gemini-3.1-pro-preview-customtools": { ...geminiModels["gemini-3.1-pro-preview-customtools"] },
	"gemini-3-flash-preview": { ...geminiModels["gemini-3-flash-preview"] },
	"claude-sonnet-4-6": withoutTemperature(claudeModels["sonnet-4-6"]),
	"claude-haiku-5-5": withoutTemperature(claudeModels["haiku-5-5"]),
	"claude-haiku-4-5@20251001": withoutTemperature({
		...claudeModels["haiku-4-5"],
		description: "Claude Haiku 4.5. Vertex AI shuts it down on 2027-02-28; use claude-haiku-5-5.",
		deprecated: true,
	}),
	"claude-opus-4-6": withoutTemperature(claudeModels["opus-4-6"]),
	"claude-opus-4-7": withoutTemperature(claudeModels["opus-4-7"]),
	"claude-opus-4-8": withoutTemperature(claudeModels["opus-4-8"]),
	"claude-opus-5-5": withoutTemperature(claudeModels["opus-5-5"]),
	"claude-opus-5": withoutTemperature(claudeModels["opus-5"]),
	"claude-sonnet-5-5": withoutTemperature(claudeModels["sonnet-5-5"]),
	"claude-sonnet-5": withoutTemperature(claudeModels["sonnet-5"]),
	"claude-fable-5-2": withoutTemperature(claudeModels["fable-5-2"]),
	"claude-fable-5-1": withoutTemperature(claudeModels["fable-5-1"]),
	"claude-fable-5": withoutTemperature(claudeModels["fable-5"]),
	"claude-mythos-5-2": withoutTemperature(claudeModels["mythos-5-2"]),
	"claude-mythos-5-1": withoutTemperature(claudeModels["mythos-5-1"]),
	"claude-mythos-5": withoutTemperature(claudeModels["mythos-5"]),
	"claude-opus-4-5@20251101": withoutTemperature({
		...claudeModels["opus-4-5"],
		description: "Claude Opus 4.5. Vertex AI shuts it down on 2027-01-22; use claude-opus-5-5.",
		deprecated: true,
	}),
} as const satisfies Record<string, ModelInfo>

export const VERTEX_REGIONS = [
	{ value: "global", label: "global" },
	{ value: "us", label: "us" },
	{ value: "eu", label: "eu" },
	{ value: "us-central1", label: "us-central1" },
	{ value: "us-east1", label: "us-east1" },
	{ value: "us-east4", label: "us-east4" },
	{ value: "us-east5", label: "us-east5" },
	{ value: "us-south1", label: "us-south1" },
	{ value: "us-west1", label: "us-west1" },
	{ value: "us-west2", label: "us-west2" },
	{ value: "us-west3", label: "us-west3" },
	{ value: "us-west4", label: "us-west4" },
	{ value: "northamerica-northeast1", label: "northamerica-northeast1" },
	{ value: "northamerica-northeast2", label: "northamerica-northeast2" },
	{ value: "southamerica-east1", label: "southamerica-east1" },
	{ value: "europe-west1", label: "europe-west1" },
	{ value: "europe-west2", label: "europe-west2" },
	{ value: "europe-west3", label: "europe-west3" },
	{ value: "europe-west4", label: "europe-west4" },
	{ value: "europe-west6", label: "europe-west6" },
	{ value: "europe-central2", label: "europe-central2" },
	{ value: "asia-east1", label: "asia-east1" },
	{ value: "asia-east2", label: "asia-east2" },
	{ value: "asia-northeast1", label: "asia-northeast1" },
	{ value: "asia-northeast2", label: "asia-northeast2" },
	{ value: "asia-northeast3", label: "asia-northeast3" },
	{ value: "asia-south1", label: "asia-south1" },
	{ value: "asia-south2", label: "asia-south2" },
	{ value: "asia-southeast1", label: "asia-southeast1" },
	{ value: "asia-southeast2", label: "asia-southeast2" },
	{ value: "australia-southeast1", label: "australia-southeast1" },
	{ value: "australia-southeast2", label: "australia-southeast2" },
	{ value: "me-west1", label: "me-west1" },
	{ value: "me-central1", label: "me-central1" },
	{ value: "africa-south1", label: "africa-south1" },
]
