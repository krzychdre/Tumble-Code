import type OpenAI from "openai"
import type Anthropic from "@anthropic-ai/sdk"

import { convertOpenAIToolsToAnthropic } from "../../../core/prompts/tools/native-tools/converters"

/**
 * Tool definitions for Claude on the Messages API (Anthropic, Vertex). `eager_input_streaming` streams each
 * tool's input as it is generated, without server-side buffering; it replaces the
 * `fine-grained-tool-streaming-2025-05-14` beta header
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming).
 */
export function claudeTools(tools: OpenAI.Chat.ChatCompletionTool[]): Anthropic.Tool[] {
	return convertOpenAIToolsToAnthropic(tools).map((tool) => ({ ...tool, eager_input_streaming: true }))
}
