import type { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"
import type { GenerateContentConfig } from "@google/genai"

import type { ModelInfo, ProviderSettings, ReasoningEffortExtended } from "@tumble-code/types"

import { shouldUseReasoningBudget, shouldUseReasoningEffort } from "@tumble-code/core/browser"

export type OpenRouterReasoningParams = {
	effort?: ReasoningEffortExtended
	max_tokens?: number
	exclude?: boolean
	enabled?: boolean
}

export type AnthropicReasoningParams = Anthropic.Messages.ThinkingConfigParam

export type OpenAiReasoningParams = { reasoning_effort: OpenAI.Chat.ChatCompletionCreateParams["reasoning_effort"] }

// Valid Gemini thinking levels for effort-based reasoning
const GEMINI_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"] as const

export type GeminiThinkingLevel = (typeof GEMINI_THINKING_LEVELS)[number]

export function isGeminiThinkingLevel(value: unknown): value is GeminiThinkingLevel {
	return typeof value === "string" && GEMINI_THINKING_LEVELS.includes(value as GeminiThinkingLevel)
}

// @google/genai 2.x types `thinkingLevel` as its `ThinkingLevel` enum ("LOW",
// "HIGH", ...). We keep sending the lowercase names the Gemini API documents
// (the SDK copies `thinkingConfig` to the request body unchanged), so the SDK's
// field is replaced here instead of intersected (the intersection is `never`).
export type GeminiReasoningParams = Omit<NonNullable<GenerateContentConfig["thinkingConfig"]>, "thinkingLevel"> & {
	thinkingLevel?: GeminiThinkingLevel
}

export type GetModelReasoningOptions = {
	model: ModelInfo
	reasoningBudget: number | undefined
	reasoningEffort: ReasoningEffortExtended | "disable" | undefined
	settings: ProviderSettings
}

export const getOpenRouterReasoning = ({
	model,
	reasoningBudget,
	reasoningEffort,
	settings,
}: GetModelReasoningOptions): OpenRouterReasoningParams | undefined => {
	// Adaptive-thinking Claude (the thinking toggle): OpenRouter ignores a token budget there and
	// passes `effort` on as output_config.effort. Without a level of the model it applies the default.
	if (model.supportsReasoningBinary) {
		if (!settings.enableReasoningEffort) return undefined
		const effort = getAnthropicEffort({ model, settings })
		return effort ? { effort } : { enabled: true }
	}

	if (shouldUseReasoningBudget({ model, settings })) {
		return reasoningBudget === undefined ? undefined : { max_tokens: reasoningBudget }
	}

	return shouldUseReasoningEffort({ model, settings })
		? reasoningEffort && reasoningEffort !== "disable"
			? { effort: reasoningEffort as ReasoningEffortExtended }
			: undefined
		: undefined
}

/** A budget only where `getModelParams` found one that fits below max_tokens. */
export const getAnthropicReasoning = ({
	model,
	reasoningBudget,
	settings,
}: GetModelReasoningOptions): AnthropicReasoningParams | undefined =>
	shouldUseReasoningBudget({ model, settings }) && reasoningBudget !== undefined
		? { type: "enabled", budget_tokens: reasoningBudget }
		: undefined

/** The effort levels the Anthropic Messages API accepts in `output_config.effort`. */
const ANTHROPIC_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const

export type AnthropicEffort = (typeof ANTHROPIC_EFFORT_LEVELS)[number]

/**
 * The `output_config.effort` to send for a Claude model, or undefined to omit it (the API then
 * runs the model's own default). Effort is independent of the thinking toggle: it also sets the
 * depth when thinking is off, and on Opus 5.5, Fable and Mythos it is the only depth control
 * because thinking cannot be turned off there.
 *
 * Only a level the model lists in `supportsReasoningEffort` is sent. A value carried over from
 * another model or provider ("minimal", "none", "disable", or "xhigh" on a model without it) is
 * dropped instead of being sent, because the API rejects an unsupported level with a 400. Models
 * without a level list (Sonnet 4.5, Sonnet 4, Opus 4, Haiku 4.5) never get the field.
 */
export const getAnthropicEffort = ({
	model,
	settings,
}: {
	model: ModelInfo
	settings: ProviderSettings
}): AnthropicEffort | undefined => {
	const levels = model.supportsReasoningEffort
	const selected = settings.reasoningEffort

	if (!Array.isArray(levels) || !selected) {
		return undefined
	}

	return levels.includes(selected) && (ANTHROPIC_EFFORT_LEVELS as readonly string[]).includes(selected)
		? (selected as AnthropicEffort)
		: undefined
}

/** The `thinking` value and the `output_config.effort` of a Claude request (Anthropic, Vertex, Bedrock). */
export type ClaudeThinking = {
	thinking?: AnthropicReasoningParams
	effort?: AnthropicEffort
}

/**
 * Claude's thinking and effort from the catalog fields (see `claudeModels`). The thinking toggle on
 * sends adaptive thinking with summarized text (`display` defaults to "omitted" on Claude 5 and Opus
 * 4.7 and later), or a budget on models without adaptive thinking; models whose `thinkingOff` is
 * "unavailable" always get adaptive thinking. An unset toggle omits `thinking`, so the model runs its
 * documented default. Off (an explicit false) sends the model's `thinkingOff` value, else no
 * `thinking`; the effort is then capped at the `maxEffort` the API accepts, as Claude Code does,
 * because a higher level is a 400 there.
 */
export const getClaudeThinking = ({
	model,
	settings,
	reasoningBudget,
}: {
	model: ModelInfo
	settings: ProviderSettings
	reasoningBudget: number | undefined
}): ClaudeThinking => {
	const effort = getAnthropicEffort({ model, settings })

	if (!model.supportsReasoningBinary) {
		return {
			thinking: getAnthropicReasoning({ model, reasoningBudget, reasoningEffort: undefined, settings }),
			effort,
		}
	}

	const off = model.thinkingOff
	// Where thinking cannot be turned off the settings show no toggle, so a stored value means nothing.
	if (settings.enableReasoningEffort || off?.type === "unavailable") {
		return { thinking: { type: "adaptive", display: "summarized" }, effort }
	}

	if (settings.enableReasoningEffort === undefined || !off) {
		return { effort }
	}

	const aboveCap =
		off.maxEffort &&
		effort &&
		ANTHROPIC_EFFORT_LEVELS.indexOf(effort) > ANTHROPIC_EFFORT_LEVELS.indexOf(off.maxEffort)
	return { thinking: { type: off.type }, effort: aboveCap ? off.maxEffort : effort }
}

/**
 * Whether a Claude request with this `thinking` value thinks, so its conversation carries thinking
 * blocks: any value but "disabled" ("between_tools" still returns progress updates as thinking
 * blocks). An omitted value runs the model's default, which is thinking exactly where the catalog
 * has a `thinkingOff` value; on Opus 4.6 to 4.8 and the budget models it is off (thinking page,
 * Configuring thinking, column "No `thinking` field").
 */
export const claudeThinks = (model: ModelInfo, { thinking }: ClaudeThinking): boolean =>
	thinking ? thinking.type !== "disabled" : model.thinkingOff !== undefined

export const getOpenAiReasoning = ({
	model,
	reasoningEffort,
	settings,
}: GetModelReasoningOptions): OpenAiReasoningParams | undefined => {
	if (!shouldUseReasoningEffort({ model, settings })) return undefined
	if (reasoningEffort === "disable" || !reasoningEffort) return undefined

	// Include "none" | "minimal" | "low" | "medium" | "high" literally
	return {
		reasoning_effort: reasoningEffort as OpenAI.Chat.ChatCompletionCreateParams["reasoning_effort"],
	}
}

/** Every Gemini model in the catalog takes `thinking_level`; Google documents no budget for them. */
export const getGeminiReasoning = ({
	model,
	settings,
}: GetModelReasoningOptions): GeminiReasoningParams | undefined => {
	// For effort-based Gemini models, rely directly on the selected effort value.
	// We intentionally ignore enableReasoningEffort here so that explicitly chosen
	// efforts in the UI (e.g. "High" for gemini-3.1-pro-preview) always translate
	// into a thinkingConfig, regardless of legacy boolean flags.
	const selectedEffort = (settings.reasoningEffort ?? model.reasoningEffort) as
		ReasoningEffortExtended | "disable" | undefined

	// Respect "off" / unset semantics from the effort selector itself.
	if (!selectedEffort || selectedEffort === "disable") {
		return undefined
	}

	// Validate that the selected effort is supported by this specific model.
	// e.g. gemini-3.1-pro-preview has no "minimal" level: sending it (carried over
	// from a different model's settings) causes errors.
	const effortToUse =
		Array.isArray(model.supportsReasoningEffort) &&
		isGeminiThinkingLevel(selectedEffort) &&
		!model.supportsReasoningEffort.includes(selectedEffort)
			? model.reasoningEffort
			: selectedEffort

	// Effort-based models on Google GenAI support minimal/low/medium/high levels; Gemini 4 Hydrogen adds xhigh.
	if (!effortToUse || !isGeminiThinkingLevel(effortToUse)) {
		return undefined
	}

	return { thinkingLevel: effortToUse, includeThoughts: true }
}
