// cd src && ./node_modules/.bin/vitest run api/transform/__tests__/reasoning.spec.ts
// When a model uses a budget or an effort at all is decided by shouldUseReasoningBudget and
// shouldUseReasoningEffort (packages/core, own spec). This spec covers how each provider format
// turns that decision into its request field.

import { type ModelInfo, type ProviderSettings, anthropicModels } from "@tumble-code/types"

import {
	type ClaudeThinking,
	getAnthropicEffort,
	getAnthropicReasoning,
	getClaudeThinking,
	getGeminiReasoning,
	getOpenAiReasoning,
	getOpenRouterReasoning,
	isGeminiThinkingLevel,
	type GetModelReasoningOptions,
} from "../reasoning"

const base: ModelInfo = { contextWindow: 16_000, supportsPromptCache: true }

// A model that must think with a budget, one that may (with the toggle), and one with effort levels.
const requiredBudget: ModelInfo = { ...base, requiredReasoningBudget: true }
const optionalBudget: ModelInfo = { ...base, supportsReasoningBudget: true }
const effortModel: ModelInfo = { ...base, supportsReasoningEffort: true }
// Adaptive-thinking Claude on OpenRouter: the toggle, a budget OpenRouter ignores, effort levels.
const adaptiveClaude: ModelInfo = {
	...optionalBudget,
	supportsReasoningBinary: true,
	supportsReasoningEffort: ["low", "medium", "high"],
}

function options(model: ModelInfo, settings: ProviderSettings = {}, extra: Partial<GetModelReasoningOptions> = {}) {
	return { model, settings, reasoningBudget: 2000, reasoningEffort: undefined, ...extra } as GetModelReasoningOptions
}

describe("getOpenRouterReasoning", () => {
	it.each([
		["a required budget", options(requiredBudget, {}, { reasoningEffort: "high" }), { max_tokens: 2000 }],
		[
			"an optional budget that is on",
			options(optionalBudget, { enableReasoningEffort: true }),
			{ max_tokens: 2000 },
		],
		["an optional budget that is off", options(optionalBudget, { enableReasoningEffort: false }), undefined],
		[
			"an effort",
			options(effortModel, { reasoningEffort: "minimal" }, { reasoningEffort: "minimal" }),
			{ effort: "minimal" },
		],
		["an effort model without an effort", options(effortModel, { reasoningEffort: "low" }), undefined],
		[
			"an effort of disable",
			options(effortModel, { reasoningEffort: "low" }, { reasoningEffort: "disable" }),
			undefined,
		],
		["a model without reasoning", options(base, {}, { reasoningEffort: "high" }), undefined],
		[
			"adaptive Claude with a level it lists",
			options(adaptiveClaude, { enableReasoningEffort: true, reasoningEffort: "high" }),
			{ effort: "high" },
		],
		[
			"adaptive Claude with a level it does not list",
			options(adaptiveClaude, { enableReasoningEffort: true, reasoningEffort: "minimal" }),
			{ enabled: true },
		],
		[
			"adaptive Claude with the toggle off",
			options(adaptiveClaude, { enableReasoningEffort: false, reasoningEffort: "high" }),
			undefined,
		],
	])("%s", (_label, input, expected) => {
		expect(getOpenRouterReasoning(input)).toEqual(expected)
	})
})

describe("getAnthropicReasoning", () => {
	it.each([
		["a required budget", options(requiredBudget), { type: "enabled", budget_tokens: 2000 }],
		[
			"an optional budget that is on",
			options(optionalBudget, { enableReasoningEffort: true }),
			{ type: "enabled", budget_tokens: 2000 },
		],
		["an optional budget that is off", options(optionalBudget), undefined],
		["an effort model", options(effortModel, { reasoningEffort: "high" }, { reasoningEffort: "high" }), undefined],
	])("%s", (_label, input, expected) => {
		expect(getAnthropicReasoning(input)).toEqual(expected)
	})
})

describe("getClaudeThinking", () => {
	// The real catalog records: the thinking contract per model is catalog data.
	it.each<[string, keyof typeof anthropicModels, ProviderSettings, ClaudeThinking]>([
		[
			"adaptive thinking with the toggle on (Opus 4.6, no longer a budget)",
			"claude-opus-4-6",
			{ enableReasoningEffort: true, reasoningEffort: "max" },
			{ thinking: { type: "adaptive", display: "summarized" }, effort: "max" },
		],
		[
			"no thinking with the toggle off (Opus 4.6)",
			"claude-opus-4-6",
			{ reasoningEffort: "low" },
			{ effort: "low" },
		],
		[
			"no thinking with the toggle unset, the model's default (Sonnet 5 thinks by default)",
			"claude-sonnet-5",
			{ reasoningEffort: "xhigh" },
			{ effort: "xhigh" },
		],
		[
			"disabled at any effort (Sonnet 5)",
			"claude-sonnet-5",
			{ enableReasoningEffort: false, reasoningEffort: "xhigh" },
			{ thinking: { type: "disabled" }, effort: "xhigh" },
		],
		[
			"disabled with the effort capped at high (Opus 5)",
			"claude-opus-5",
			{ enableReasoningEffort: false, reasoningEffort: "xhigh" },
			{ thinking: { type: "disabled" }, effort: "high" },
		],
		[
			"disabled with the model's default effort (Haiku 5.5)",
			"claude-haiku-5-5",
			{ enableReasoningEffort: false },
			{ thinking: { type: "disabled" }, effort: undefined },
		],
		[
			"between_tools with the effort capped at high (Sonnet 5.5)",
			"claude-sonnet-5-5",
			{ enableReasoningEffort: false, reasoningEffort: "max" },
			{ thinking: { type: "between_tools" }, effort: "high" },
		],
		[
			"between_tools below the cap (Sonnet 5.5)",
			"claude-sonnet-5-5",
			{ enableReasoningEffort: false, reasoningEffort: "low" },
			{ thinking: { type: "between_tools" }, effort: "low" },
		],
		[
			"adaptive thinking whatever the stored toggle where it cannot be turned off (Opus 5.5)",
			"claude-opus-5-5",
			{ enableReasoningEffort: false, reasoningEffort: "max" },
			{ thinking: { type: "adaptive", display: "summarized" }, effort: "max" },
		],
		[
			"adaptive thinking without a stored toggle (Fable 5.2)",
			"claude-fable-5-2",
			{},
			{ thinking: { type: "adaptive", display: "summarized" }, effort: undefined },
		],
		[
			"a budget on a model without adaptive thinking (Opus 4.5)",
			"claude-opus-4-5-20251101",
			{ enableReasoningEffort: true, reasoningEffort: "low" },
			{ thinking: { type: "enabled", budget_tokens: 2000 }, effort: "low" },
		],
		["nothing with the budget off (Haiku 4.5)", "claude-haiku-4-5-20251001", {}, { effort: undefined }],
	])("sends %s", (_label, modelId, settings, expected) => {
		expect(getClaudeThinking({ model: anthropicModels[modelId], settings, reasoningBudget: 2000 })).toEqual(
			expected,
		)
	})
})

describe("getAnthropicEffort", () => {
	const levels: ModelInfo = { ...base, supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"] }

	it.each([
		[
			"a listed level, with thinking off",
			levels,
			{ reasoningEffort: "xhigh", enableReasoningEffort: false },
			"xhigh",
		],
		["nothing without a chosen level (the model default runs)", levels, {}, undefined],
		["nothing for a level the model does not list", levels, { reasoningEffort: "minimal" }, undefined],
		[
			"nothing for a listed level the Messages API does not take",
			{ ...base, supportsReasoningEffort: ["none", "low"] },
			{ reasoningEffort: "none" },
			undefined,
		],
		["nothing for a model without a level list", effortModel, { reasoningEffort: "high" }, undefined],
	])("sends %s", (_label, model, settings, expected) => {
		expect(getAnthropicEffort({ model: model as ModelInfo, settings: settings as ProviderSettings })).toBe(expected)
	})
})

describe("getOpenAiReasoning", () => {
	it.each([
		[
			"the effort literally",
			options(effortModel, { reasoningEffort: "none" }, { reasoningEffort: "none" }),
			{ reasoning_effort: "none" },
		],
		["nothing without an effort", options(effortModel, { reasoningEffort: "low" }), undefined],
		[
			"nothing for disable",
			options(effortModel, { reasoningEffort: "low" }, { reasoningEffort: "disable" }),
			undefined,
		],
		["nothing for a budget model", options(requiredBudget, {}, { reasoningEffort: "high" }), undefined],
	])("sends %s", (_label, input, expected) => {
		expect(getOpenAiReasoning(input)).toEqual(expected)
	})
})

describe("getGeminiReasoning", () => {
	const gemini3: ModelInfo = { ...base, supportsReasoningEffort: ["low", "high"], reasoningEffort: "high" }

	it.each([
		// Explicitly chosen efforts count even with the legacy boolean toggle off.
		[
			"the chosen level",
			gemini3,
			{ reasoningEffort: "low", enableReasoningEffort: false },
			{ thinkingLevel: "low", includeThoughts: true },
		],
		[
			"xhigh when the model lists it",
			{ ...gemini3, supportsReasoningEffort: ["low", "high", "xhigh"] },
			{ reasoningEffort: "xhigh" },
			{ thinkingLevel: "xhigh", includeThoughts: true },
		],
		["the model default without a choice", gemini3, {}, { thinkingLevel: "high", includeThoughts: true }],
		[
			"the model default for a level it does not list",
			gemini3,
			{ reasoningEffort: "xhigh" },
			{ thinkingLevel: "high", includeThoughts: true },
		],
		["nothing for disable", gemini3, { reasoningEffort: "disable" }, undefined],
		["nothing for a level Gemini does not have", gemini3, { reasoningEffort: "none" }, undefined],
		[
			"nothing when the model default is not a Gemini level either",
			{ ...gemini3, reasoningEffort: "none" },
			{ reasoningEffort: "minimal" },
			undefined,
		],
		[
			"any Gemini level when the model lists none",
			effortModel,
			{ reasoningEffort: "minimal" },
			{ thinkingLevel: "minimal", includeThoughts: true },
		],
		["nothing without any effort", base, {}, undefined],
	])("sends %s", (_label, model, settings, expected) => {
		expect(getGeminiReasoning(options(model as ModelInfo, settings as ProviderSettings))).toEqual(expected)
	})

	it.each([
		["minimal", true],
		["high", true],
		["none", false],
		["xhigh", true],
		[undefined, false],
	])("isGeminiThinkingLevel(%s) is %s", (value, expected) => {
		expect(isGeminiThinkingLevel(value)).toBe(expected)
	})
})
