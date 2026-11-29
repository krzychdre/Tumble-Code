import OpenAI from "openai"

import {
	type ModelInfo,
	QWEN_CODE_INTERNATIONAL_BASE_URL,
	qwenCodeDefaultModelId,
	qwenCodeModels,
} from "@tumble-code/types"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import type { CompletionResult } from "../index"
import { BaseOpenAiCompatibleProvider } from "./base-openai-compatible-provider"
import { openAiCompletionUsage } from "./utils/completion-usage"

/** DashScope's switch for the hybrid thinking models; not an OpenAI field. */
type ThinkingSwitch = { enable_thinking?: boolean }

/**
 * Alibaba Cloud Model Studio Coding Plan: OpenAI-compatible Chat Completions with a
 * Coding Plan API key (sk-sp-...).
 * @see https://www.alibabacloud.com/help/en/model-studio/coding-plan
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

	// The settings' reasoning checkbox, sent both ways: the server default differs per model.
	private thinkingSwitch(): ThinkingSwitch {
		return this.getModel().info.supportsReasoningBinary
			? { enable_thinking: this.options.enableReasoningEffort === true }
			: {}
	}

	protected override getExtraStreamParams(): ThinkingSwitch {
		return this.thinkingSwitch()
	}

	override async completePromptWithUsage(prompt: string): Promise<CompletionResult> {
		const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming & ThinkingSwitch = {
			model: this.getModel().id,
			messages: [{ role: "user", content: prompt }],
			...this.thinkingSwitch(),
		}

		const response = await this.sendCompletion(params)

		return {
			text: response.choices?.[0]?.message.content || "",
			usage: openAiCompletionUsage(response.usage),
		}
	}
}
