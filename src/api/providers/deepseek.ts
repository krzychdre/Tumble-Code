import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	type ModelInfo,
	type ReasoningEffortExtended,
	deepSeekDefaultModelId,
	deepSeekModelAliases,
	DEEP_SEEK_DEFAULT_TEMPERATURE,
	providerModelDefinitions,
	resolveCatalogModel,
} from "@tumble-code/types"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import { getModelParams } from "../transform/model-params"
import { convertToR1Format } from "../transform/r1-format"

import type { CompletionResult } from "../index"
import { BaseOpenAiCompatibleProvider } from "./base-openai-compatible-provider"
import { getModelsFromCache } from "./fetchers/modelCache"
import { openAiCompletionUsage } from "./utils/completion-usage"

type DeepSeekThinkingParams = {
	thinking?: { type: "enabled" | "disabled" }
	reasoning_effort?: ReasoningEffortExtended
}

// The models that take DeepSeek's thinking toggle. A legacy name DeepSeek still
// serves (deepseek-v4-flash, deepseek-v4-flash-vision-exp: both answered by
// V4.1 Flash) counts as the model it aliases.
const deepSeekThinkingModels = new Set(["deepseek-flash", "deepseek-v4-pro"])
const supportsDeepSeekThinkingToggle = (modelId: string) =>
	deepSeekThinkingModels.has(
		Object.hasOwn(deepSeekModelAliases, modelId)
			? deepSeekModelAliases[modelId as keyof typeof deepSeekModelAliases]
			: modelId,
	)

// Only the known thinking models and the retired reasoner name (kept for
// compatible endpoints that may still serve it) support DeepSeek's thinking
// fields. Custom model IDs still fall back to default metadata, but should
// not receive these request parameters.
const isDeepSeekThinkingEnabled = (modelId: string, options: ApiHandlerOptions) => {
	if (options.enableReasoningEffort === false || options.reasoningEffort === "disable") {
		return false
	}

	return modelId === "deepseek-reasoner" || supportsDeepSeekThinkingToggle(modelId)
}

/** The `{ id, info }` that `DeepSeekHandler.getModel()` reports, reading the warm model cache when present. */
export function resolveDeepSeekModel(options: ApiHandlerOptions): { id: string; info: ModelInfo } {
	const cachedModels = getModelsFromCache("deepseek")
	const { id, info } = resolveCatalogModel(options.apiModelId, {
		...providerModelDefinitions.deepseek,
		models: cachedModels
			? { ...providerModelDefinitions.deepseek.models, ...cachedModels }
			: providerModelDefinitions.deepseek.models,
	})
	return { id, info }
}

export class DeepSeekHandler extends BaseOpenAiCompatibleProvider<string> {
	// DeepSeek sends reasoning in reasoning_content, not inline <think> tags.
	protected override readonly parseThinkTags = false

	constructor(options: ApiHandlerOptions) {
		super({
			...options,
			providerName: "DeepSeek",
			baseURL: options.deepSeekBaseUrl || "https://api.deepseek.com",
			apiKey: options.deepSeekApiKey || "not-provided",
			defaultProviderModelId: deepSeekDefaultModelId,
			providerModels: providerModelDefinitions.deepseek.models as Record<string, ModelInfo>,
			defaultTemperature: DEEP_SEEK_DEFAULT_TEMPERATURE,
		})
	}

	override getModel() {
		const { id, info } = resolveDeepSeekModel(this.options)
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: DEEP_SEEK_DEFAULT_TEMPERATURE,
		})
		return { id, info, ...params }
	}

	// Convert messages to R1 format (merges consecutive same-role messages).
	// This is required for DeepSeek which does not support successive messages with the same role.
	// For thinking models, enable mergeToolResultText to preserve reasoning_content
	// during tool call sequences. Without this, environment_details text after tool_results would
	// create user messages that cause DeepSeek to drop all previous reasoning_content.
	// See: https://api-docs.deepseek.com/guides/thinking_mode
	protected override convertMessages(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
	): OpenAI.Chat.ChatCompletionMessageParam[] {
		const { id: modelId } = this.getModel()
		const isThinkingModel = isDeepSeekThinkingEnabled(modelId, this.options)
		return convertToR1Format([{ role: "user", content: systemPrompt }, ...messages], {
			mergeToolResultText: isThinkingModel,
		})
	}

	/**
	 * DeepSeek documents the output limit as `max_tokens` (it has no `max_completion_tokens`).
	 * The value is getModelParams' 20% cap of the context, not the 384K the model allows,
	 * unless the user set modelMaxTokens.
	 */
	protected override getSamplingParams() {
		const { id: modelId, maxTokens, temperature } = this.getModel()
		const isThinkingModel = isDeepSeekThinkingEnabled(modelId, this.options)
		return {
			max_tokens: this.options.modelMaxTokens || maxTokens,
			...(!isThinkingModel && { temperature: temperature ?? DEEP_SEEK_DEFAULT_TEMPERATURE }),
		}
	}

	/** `thinking` and DeepSeek's `reasoning_effort` scale, for both request paths. */
	protected override getExtraStreamParams(): DeepSeekThinkingParams {
		const { id: modelId, reasoningEffort } = this.getModel()
		const isThinkingModel = isDeepSeekThinkingEnabled(modelId, this.options)
		const thinking = supportsDeepSeekThinkingToggle(modelId)
			? ({ type: isThinkingModel ? "enabled" : "disabled" } as const)
			: isThinkingModel
				? ({ type: "enabled" } as const)
				: undefined
		// getModelParams passes only a level the model lists: low, high or max.
		const effort = isThinkingModel ? reasoningEffort : undefined
		return { ...(thinking && { thinking }), ...(effort && { reasoning_effort: effort }) }
	}

	/** Matches pre-refactor OpenAiHandler behavior: DeepSeek one-shot completions always send `max_tokens`. */
	override async completePromptWithUsage(
		prompt: string,
		options?: { signal?: AbortSignal; reasoning?: "default" | "low" },
	): Promise<CompletionResult> {
		const { id, maxTokens } = this.getModel()
		const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
			model: id,
			messages: [{ role: "user", content: prompt }],
			max_tokens: this.options.modelMaxTokens || maxTokens,
			...this.getExtraStreamParams(),
		}

		const response = await this.sendCompletion(params, options?.signal)

		return {
			text: response.choices?.[0]?.message.content || "",
			usage: openAiCompletionUsage(response.usage),
		}
	}
}
