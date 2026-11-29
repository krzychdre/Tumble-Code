import OpenAI from "openai"

import {
	type ModelInfo,
	type ReasoningEffortExtended,
	QWEN_CODE_INTERNATIONAL_BASE_URL,
	qwenCodeDefaultModelId,
	qwenCodeModels,
} from "@tumble-code/types"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import type { CompletionResult } from "../index"
import { BaseOpenAiCompatibleProvider } from "./base-openai-compatible-provider"
import { openAiCompletionUsage } from "./utils/completion-usage"

/** DashScope's thinking fields; not OpenAI's (its reasoning_effort has no "xhigh" or "max"). */
type ThinkingParams = { enable_thinking?: boolean; reasoning_effort?: ReasoningEffortExtended }

/**
 * Alibaba Cloud Model Studio Token Plan: OpenAI-compatible Chat Completions with a
 * Token Plan API key (sk-sp-...).
 * @see https://www.alibabacloud.com/help/en/model-studio/token-plan-overview
 */
export class QwenCodeHandler extends BaseOpenAiCompatibleProvider<string> {
	constructor(options: ApiHandlerOptions) {
		super({
			...options,
			providerName: "Qwen Code",
			baseURL: options.qwenCodeBaseUrl ?? QWEN_CODE_INTERNATIONAL_BASE_URL,
			apiKey: options.qwenCodeApiKey ?? "not-provided",
			defaultProviderModelId: qwenCodeDefaultModelId,
			providerModels: qwenCodeModels as Record<string, ModelInfo>,
		})
	}

	/**
	 * A hybrid model gets the reasoning checkbox both ways, because the server default differs per
	 * model. An effort model gets `enable_thinking: false` when the user turned thinking off and the
	 * model lists "disable"; otherwise the chosen effort, or the model default when the model does
	 * not list the chosen one (a value left over from another model).
	 */
	private thinkingParams(): ThinkingParams {
		const { info } = this.getModel()
		const levels = info.supportsReasoningEffort

		if (info.supportsReasoningBinary) {
			return { enable_thinking: this.options.enableReasoningEffort === true }
		}
		if (!Array.isArray(levels)) {
			return {}
		}

		const chosen = this.options.reasoningEffort
		const off = this.options.enableReasoningEffort === false || chosen === "disable"
		if (off && levels.includes("disable")) {
			return { enable_thinking: false }
		}
		const effort = chosen && chosen !== "disable" && levels.includes(chosen) ? chosen : info.reasoningEffort
		return { reasoning_effort: effort }
	}

	protected override getExtraStreamParams(): ThinkingParams {
		return this.thinkingParams()
	}

	override async completePromptWithUsage(prompt: string): Promise<CompletionResult> {
		const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming & ThinkingParams = {
			model: this.getModel().id,
			messages: [{ role: "user", content: prompt }],
			...this.thinkingParams(),
		}

		const response = await this.sendCompletion(params)

		return {
			text: response.choices?.[0]?.message.content || "",
			usage: openAiCompletionUsage(response.usage),
		}
	}
}
