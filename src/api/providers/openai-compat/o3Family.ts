import type { Anthropic } from "@anthropic-ai/sdk"
import type OpenAI from "openai"

import type { ModelInfo } from "@tumble-code/types"
import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import { convertToOpenAiMessages } from "../../transform/openai-format"
import type { ApiHandlerCreateMessageMetadata } from "../../index"

const O3_FAMILY_PATTERN = /(?:^|\/)o[134](?:$|-)/i
const O3_REASONING_EFFORTS = new Set(["low", "medium", "high"])

/** True for OpenAI o1/o3/o4 reasoning models routed through the Chat Completions endpoint. */
export function isO3FamilyModel(modelId: string): boolean {
	return O3_FAMILY_PATTERN.test(modelId)
}

interface BuildO3RequestParamsInput {
	modelId: string
	systemPrompt: string
	messages: Anthropic.Messages.MessageParam[]
	modelInfo: ModelInfo
	options: ApiHandlerOptions
	tools: OpenAI.Chat.ChatCompletionTool[] | undefined
	metadata: ApiHandlerCreateMessageMetadata | undefined
	parallelToolCalls: boolean
}

function baseO3Params(input: BuildO3RequestParamsInput) {
	const rawEffort = input.options.reasoningEffort ?? input.modelInfo.reasoningEffort
	const reasoning_effort =
		rawEffort && O3_REASONING_EFFORTS.has(rawEffort) ? (rawEffort as "low" | "medium" | "high") : undefined

	return {
		model: input.modelId,
		messages: [
			{
				role: "developer" as const,
				content: `Formatting re-enabled\n${input.systemPrompt}`,
			},
			...convertToOpenAiMessages(input.messages),
		],
		reasoning_effort,
		temperature: undefined,
		tools: input.tools,
		tool_choice: input.metadata?.tool_choice,
		parallel_tool_calls: input.parallelToolCalls,
	}
}

export function buildO3StreamingRequestParams(
	input: BuildO3RequestParamsInput & { isGrokXAI: boolean },
): OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming {
	return {
		...baseO3Params(input),
		stream: true,
		...(input.isGrokXAI ? {} : { stream_options: { include_usage: true } }),
	}
}

export function buildO3NonStreamingRequestParams(
	input: BuildO3RequestParamsInput,
): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
	return baseO3Params(input)
}
