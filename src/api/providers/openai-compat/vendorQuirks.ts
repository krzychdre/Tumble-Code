import type OpenAI from "openai"

import { type ModelInfo, findZaiModelInId, zaiModelAlwaysReasons } from "@tumble-code/types"
import { type ApiHandlerOptions, shouldUseReasoningEffort } from "@tumble-code/core/browser"

/**
 * Custom interface for GLM params to support thinking mode.
 * GLM models (GLM-4.5, GLM-4.6, GLM-4.7, GLM-5) from z.ai support a thinking
 * object that enables chain-of-thought reasoning.
 *
 * - { type: "enabled" } - Thinking, earlier turns' reasoning is cleared
 * - { type: "enabled", clear_thinking: false } - Preserved thinking: the reasoning sent back is kept
 * - { type: "disabled" } - No thinking
 *
 * The depth of thinking travels separately, as `reasoning_effort`.
 *
 * @see https://docs.z.ai/guides/capabilities/thinking
 */
export type GLMChatCompletionParams = OpenAI.Chat.ChatCompletionCreateParamsStreaming & {
	thinking?: { type: "enabled" | "disabled"; clear_thinking?: boolean }
}

/** Extracts the hostname (without port) from a base URL, or `""` when invalid. */
export function getUrlHost(baseUrl?: string): string {
	try {
		return new URL(baseUrl ?? "").hostname
	} catch {
		return ""
	}
}

/** Matches x.ai and its subdomains only (so hosts like `box.ai` still receive `stream_options`). */
export function isGrokXAI(host: string): boolean {
	return host === "x.ai" || host.endsWith(".x.ai")
}

/**
 * Detects if the model ID is a GLM model that supports thinking mode.
 * Matches GLM-4.5, GLM-4.6, GLM-4.7, GLM-5 and their variants.
 */
export function isGLMThinkingModel(modelId: string): boolean {
	const normalized = modelId.toLowerCase()
	return (
		normalized.includes("glm-4.5") ||
		normalized.includes("glm-4.6") ||
		normalized.includes("glm-4.7") ||
		normalized.includes("glm-5")
	)
}

/**
 * Detects GLM models that always reason. These reject `thinking: { type: "disabled" }`
 * with an API error, so reasoning must stay enabled even when the user turns it off.
 */
export function isGLMForcedThinkingModel(modelId: string): boolean {
	const zaiInfo = findZaiModelInId(modelId)
	return zaiInfo !== undefined && zaiModelAlwaysReasons(zaiInfo)
}

/** Applies Z.ai GLM `thinking` request params when targeting a GLM thinking model. */
export function applyGLMThinkingParams(
	requestOptions: GLMChatCompletionParams,
	modelId: string,
	modelInfo: ModelInfo,
	options: ApiHandlerOptions,
): void {
	if (!isGLMThinkingModel(modelId)) {
		return
	}

	const useReasoning = shouldUseReasoningEffort({ model: modelInfo, settings: options })
	if (useReasoning || isGLMForcedThinkingModel(modelId)) {
		requestOptions.thinking = {
			type: "enabled",
			...(options.openAiPreserveReasoning && { clear_thinking: false }),
		}
	} else {
		requestOptions.thinking = { type: "disabled" }
	}
}

/** Marks the system prompt and the last two user messages as Anthropic-style prompt-cache breakpoints. */
export function addAnthropicCacheControl(messages: OpenAI.Chat.ChatCompletionMessageParam[]): void {
	for (const msg of messages) {
		if (msg.role === "system" && typeof msg.content === "string") {
			msg.content = [
				{
					type: "text",
					text: msg.content,
					// @ts-expect-error-next-line
					cache_control: { type: "ephemeral" },
				},
			]
		}
	}

	const lastTwoUserMessages = messages.filter((msg) => msg.role === "user").slice(-2)

	lastTwoUserMessages.forEach((msg) => {
		if (typeof msg.content === "string") {
			msg.content = [{ type: "text", text: msg.content }]
		}

		if (Array.isArray(msg.content)) {
			let lastTextPart = msg.content.filter((part) => part.type === "text").pop()

			if (!lastTextPart) {
				lastTextPart = { type: "text", text: "..." }
				msg.content.push(lastTextPart)
			}

			// @ts-expect-error-next-line
			lastTextPart["cache_control"] = { type: "ephemeral" }
		}
	})
}
