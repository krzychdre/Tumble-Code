import { z } from "zod"
import type { ModelSourceId } from "./model-source.js"

/**
 * ReasoningEffort
 */

export const reasoningEfforts = ["low", "medium", "high"] as const

export const reasoningEffortsSchema = z.enum(reasoningEfforts)

export type ReasoningEffort = z.infer<typeof reasoningEffortsSchema>

/**
 * Extended Reasoning Effort (includes "none" and "minimal")
 * Note: "disable" is a UI/control value, not a value sent as effort
 */
export const reasoningEffortsExtended = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const

export const reasoningEffortExtendedSchema = z.enum(reasoningEffortsExtended)

export type ReasoningEffortExtended = z.infer<typeof reasoningEffortExtendedSchema>

/** Whether a level a server reports (e.g. Ollama's or LiteLLM's model info) is one of ours. */
export const isReasoningEffortExtended = (value: unknown): value is ReasoningEffortExtended =>
	(reasoningEffortsExtended as readonly unknown[]).includes(value)

/**
 * Reasoning Effort user setting (includes "disable")
 */
export const reasoningEffortSettingValues = [
	"disable",
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const
export const reasoningEffortSettingSchema = z.enum(reasoningEffortSettingValues)

/**
 * Verbosity
 */

export const verbosityLevels = ["low", "medium", "high"] as const

export const verbosityLevelsSchema = z.enum(verbosityLevels)

export type VerbosityLevel = z.infer<typeof verbosityLevelsSchema>

/**
 * Service tiers (OpenAI Responses API)
 */
export const serviceTiers = ["default", "flex", "priority"] as const
export const serviceTierSchema = z.enum(serviceTiers)
export type ServiceTier = z.infer<typeof serviceTierSchema>

/**
 * ModelParameter
 */

export const modelParameters = ["max_tokens", "temperature", "reasoning", "include_reasoning"] as const

export const modelParametersSchema = z.enum(modelParameters)

export type ModelParameter = z.infer<typeof modelParametersSchema>

export const isModelParameter = (value: string): value is ModelParameter =>
	modelParameters.includes(value as ModelParameter)

/**
 * ModelInfo
 */

export const modelInfoSchema = z.object({
	maxTokens: z.number().nullish(),
	maxThinkingTokens: z.number().nullish(),
	contextWindow: z.number(),
	supportsImages: z.boolean().optional(),
	// The largest image the model takes: its longest side and its area in pixels, and its tokens.
	// Images are scaled to fit before they are sent; absent means no limit of that kind.
	maxImageSide: z.number().optional(),
	maxImagePixels: z.number().optional(),
	maxImageTokens: z.number().optional(),
	// The side of the square pixel cell one image token covers, each image side rounded up (28 when absent).
	imagePatchSize: z.number().optional(),
	// Images one request may hold; older ones are left out of the request. Absent means no limit.
	maxImagesPerRequest: z.number().optional(),
	supportsPromptCache: z.boolean(),
	// A Responses API request sends the system prompt as the first `developer` message of `input`
	// instead of top-level `instructions`, which OpenAI's GPT-6.2 and later bill uncached.
	systemPromptAsDeveloperMessage: z.boolean().optional(),
	// Capability flag to indicate whether the model supports an output verbosity parameter
	supportsVerbosity: z.boolean().optional(),
	// The verbosity the model's vendor client uses when the user picks none (Codex: `low`).
	defaultVerbosity: verbosityLevelsSchema.optional(),
	// Capability flag to indicate whether the model exposes a user-configurable max output
	// tokens control in settings. When set, the settings UI surfaces a slider that persists
	// `modelMaxTokens`; when the user leaves it unset, the default output clamp is used.
	supportsMaxTokens: z.boolean().optional(),
	supportsReasoningBudget: z.boolean().optional(),
	// Capability flag to indicate whether the model supports simple on/off binary reasoning
	supportsReasoningBinary: z.boolean().optional(),
	// The effort level is sent only while the reasoning toggle is on (Claude on OpenRouter), so the
	// settings hide the effort select when the toggle is off.
	effortRequiresReasoning: z.boolean().optional(),
	// Claude: the `thinking` value that turns thinking off, and the highest effort the API accepts with it.
	// "unavailable": thinking cannot be turned off, so the settings show no toggle and the request always
	// thinks. Without it the request omits `thinking` when the toggle is off.
	thinkingOff: z
		.object({
			type: z.enum(["disabled", "between_tools", "unavailable"]),
			maxEffort: z.literal("high").optional(),
		})
		.optional(),
	// Claude: the max_tokens sent when the user sets none, clamped to maxTokens.
	defaultMaxTokens: z.number().optional(),
	// Capability flag to indicate whether the model supports temperature parameter
	supportsTemperature: z.boolean().optional(),
	defaultTemperature: z.number().optional(),
	requiredReasoningBudget: z.boolean().optional(),
	supportsReasoningEffort: z
		.union([z.boolean(), z.array(z.enum(["disable", "none", "minimal", "low", "medium", "high", "xhigh", "max"]))])
		.optional(),
	requiredReasoningEffort: z.boolean().optional(),
	// Responses API `reasoning.mode: "pro"` (more model work at the standard token rates), sent
	// when the profile's `reasoningModePro` is on.
	supportsReasoningModePro: z.boolean().optional(),
	preserveReasoning: z.boolean().optional(),
	// Reasoning the model wants back unchanged (src/core/task/thinkingHistory.ts). Claude:
	// "signed", the model returns thinking and redacted_thinking blocks with signatures, which a
	// tool-use turn must pass back unchanged; "preserved", the same, and the API also checks each
	// block against the system prompt, the tools and every earlier message (preserved thinking),
	// so an edited history can fail with a 400. xAI: "reasoningItems", the Responses API returns
	// reasoning items with encrypted_content, which later requests send back unchanged.
	thinkingBlocks: z.enum(["signed", "preserved", "reasoningItems"]).optional(),
	supportedParameters: z.array(modelParametersSchema).optional(),
	inputPrice: z.number().optional(),
	outputPrice: z.number().optional(),
	cacheWritesPrice: z.number().optional(),
	cacheReadsPrice: z.number().optional(),
	longContextPricing: z
		.object({
			thresholdTokens: z.number(),
			inputPriceMultiplier: z.number().optional(),
			outputPriceMultiplier: z.number().optional(),
			cacheWritesPriceMultiplier: z.number().optional(),
			cacheReadsPriceMultiplier: z.number().optional(),
			appliesToServiceTiers: z.array(serviceTierSchema).optional(),
		})
		.optional(),
	description: z.string().optional(),
	// Default effort value for models that support reasoning effort
	reasoningEffort: reasoningEffortExtendedSchema.optional(),
	minTokensPerCachePoint: z.number().optional(),
	maxCachePoints: z.number().optional(),
	cachableFields: z.array(z.string()).optional(),
	// Flag to indicate if the model is deprecated and should not be used
	deprecated: z.boolean().optional(),
	// Flag to indicate if the model should hide vendor/company identity in responses
	isStealthModel: z.boolean().optional(),
	// Flag to indicate if the model is free (no cost)
	isFree: z.boolean().optional(),
	// Exclude specific native tools from being available (only applies to native protocol)
	// These tools will be removed from the set of tools available to the model
	excludedTools: z.array(z.string()).optional(),
	// Include specific native tools (only applies to native protocol)
	// These tools will be added if they belong to an allowed group in the current mode
	// Cannot force-add tools from groups the mode doesn't allow
	includedTools: z.array(z.string()).optional(),
	/**
	 * Service tiers with pricing information.
	 * Each tier can have a name (for OpenAI service tiers) and pricing overrides.
	 * The top-level input/output/cache* fields represent the default/standard tier.
	 */
	tiers: z
		.array(
			z.object({
				name: serviceTierSchema.optional(), // Service tier name (flex, priority, etc.)
				contextWindow: z.number(),
				inputPrice: z.number().optional(),
				outputPrice: z.number().optional(),
				cacheWritesPrice: z.number().optional(),
				cacheReadsPrice: z.number().optional(),
			}),
		)
		.optional(),
})

export type ModelInfo = z.infer<typeof modelInfoSchema>

/** The verbosity to use: the user's choice, else the model's default, else the API default `medium`. */
export const effectiveVerbosity = (info: ModelInfo, chosen: VerbosityLevel | undefined): VerbosityLevel =>
	chosen ?? info.defaultVerbosity ?? "medium"

export type ModelRecord = Record<string, ModelInfo>

/** @deprecated Prefer source-keyed ModelRecord payloads from the ModelSource protocol. */
export type RouterModels = Partial<Record<ModelSourceId, ModelRecord>>
