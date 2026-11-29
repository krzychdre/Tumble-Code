import { Anthropic } from "@anthropic-ai/sdk"

import type { ModelInfo } from "@tumble-code/types"

import type { ApiHandler, ApiHandlerCreateMessageMetadata } from "../index"
import { ApiStream } from "../transform/stream"
import { countTokens } from "../../utils/countTokens"
import { isStrictTool, toStrictSchema } from "../transform/strict-json-schema"
import { getApiRequestTimeout } from "./utils/timeout-config"

/**
 * Base class for API providers that implements common functionality.
 */
export abstract class BaseProvider implements ApiHandler {
	protected readonly timeoutMs: number = getApiRequestTimeout()

	abstract createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream

	abstract getModel(): { id: string; info: ModelInfo }

	/**
	 * Prepares the function tools for a Chat Completions request.
	 *
	 * `profile` is the handler's own settings (`this.options`, the profile that
	 * serves the request); BaseProvider has none of its own. A tool for which
	 * `isStrictTool` holds (the profile's `strictTools` is on and the tool is not
	 * from MCP) gets the strict schema and `strict: true`. Every other function
	 * tool keeps its original schema and is sent with `strict: false`: strict
	 * mode makes every property required, so a weaker model invents values for
	 * parameters it should leave out (read_file's `limit`, `mode`, `indentation`).
	 */
	protected convertToolsForOpenAI(
		tools: any[] | undefined,
		profile: { strictTools?: boolean } | null | undefined,
	): any[] | undefined {
		if (!tools) {
			return undefined
		}

		return tools.map((tool) => {
			if (tool.type !== "function") {
				return tool
			}

			if (!isStrictTool(profile, tool.function.name)) {
				return { ...tool, function: { ...tool.function, strict: false } }
			}

			return {
				...tool,
				function: {
					...tool.function,
					strict: true,
					parameters: this.convertToolSchemaForOpenAI(tool.function.parameters),
				},
			}
		})
	}

	/**
	 * Converts a tool schema to OpenAI's strict mode shape (all properties
	 * required, nullable types made non-nullable, additionalProperties: false on
	 * every object schema, recursively). See toStrictSchema.
	 */
	protected convertToolSchemaForOpenAI(schema: any): any {
		return toStrictSchema(schema, { stripNull: true })
	}

	/**
	 * Default token counting implementation using tiktoken.
	 * Providers can override this to use their native token counting endpoints.
	 *
	 * @param content The content to count tokens for
	 * @returns A promise resolving to the token count
	 */
	async countTokens(content: Anthropic.Messages.ContentBlockParam[]): Promise<number> {
		if (content.length === 0) {
			return 0
		}

		return countTokens(content, { useWorker: true })
	}
}
