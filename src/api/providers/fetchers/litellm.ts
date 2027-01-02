import axios from "axios"

import { isReasoningEffortExtended, type ModelInfo, type ModelRecord } from "@tumble-code/types"

import { DEFAULT_HEADERS } from "../constants"
import { logger } from "../../../utils/logging"

/**
 * The effort select for a model with `supports_reasoning`: the levels the deployment declares in
 * `reasoning_effort_levels` (the proxy rounds other levels onto them), else the standard select.
 * https://docs.litellm.ai/docs/reasoning_content
 */
function litellmReasoningEffort(modelInfo: {
	supports_reasoning?: boolean
	reasoning_effort_levels?: unknown[]
}): Pick<ModelInfo, "supportsReasoningEffort"> {
	if (!modelInfo.supports_reasoning) {
		return {}
	}
	const levels = (modelInfo.reasoning_effort_levels ?? []).filter(isReasoningEffortExtended)
	return { supportsReasoningEffort: levels.length > 0 ? levels : true }
}

/**
 * `supportsTemperature: false` when the deployment's `supported_openai_params` leaves out `temperature`.
 * The list keeps it for models that take only temperature 1 (Claude 4.7 and later, OpenAI reasoning models),
 * so those are not told apart here.
 */
function litellmTemperature(modelInfo: {
	supported_openai_params?: string[] | null
}): Pick<ModelInfo, "supportsTemperature"> {
	return modelInfo.supported_openai_params?.includes("temperature") === false ? { supportsTemperature: false } : {}
}

/**
 * Fetches available models from a LiteLLM server
 *
 * @param apiKey The API key for the LiteLLM server
 * @param baseUrl The base URL of the LiteLLM server
 * @returns A promise that resolves to a record of model IDs to model info
 * @throws Will throw an error if the request fails or the response is not as expected.
 */
export async function getLiteLLMModels(apiKey: string, baseUrl: string): Promise<ModelRecord> {
	try {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...DEFAULT_HEADERS,
		}

		if (apiKey) {
			headers["Authorization"] = `Bearer ${apiKey}`
		}
		// Use URL constructor to properly join base URL and path
		// This approach handles all edge cases including paths, query params, and fragments
		const urlObj = new URL(baseUrl)
		// Normalize the pathname by removing trailing slashes, collapsing repeated slashes,
		// and stripping a trailing /v1 so callers never build /v1/v1/model/info.
		urlObj.pathname =
			urlObj.pathname.replace(/\/+$/, "").replace(/\/+/g, "/").replace(/\/v1$/, "") + "/v1/model/info"
		const url = urlObj.href
		// Added timeout to prevent indefinite hanging
		const response = await axios.get(url, { headers, timeout: 5000 })
		const models: ModelRecord = {}

		// Process the model info from the response
		if (response.data && response.data.data && Array.isArray(response.data.data)) {
			for (const model of response.data.data) {
				const modelName = model.model_name
				const modelInfo = model.model_info
				const litellmModelName = model?.litellm_params?.model as string | undefined

				if (!modelName || !modelInfo || !litellmModelName) continue

				models[modelName] = {
					maxTokens: modelInfo.max_output_tokens || modelInfo.max_tokens || 8192,
					contextWindow: modelInfo.max_input_tokens || 200000,
					supportsImages: Boolean(modelInfo.supports_vision),
					supportsPromptCache: Boolean(modelInfo.supports_prompt_caching),
					inputPrice:
						typeof modelInfo.input_cost_per_token === "number"
							? modelInfo.input_cost_per_token * 1000000
							: undefined,
					outputPrice:
						typeof modelInfo.output_cost_per_token === "number"
							? modelInfo.output_cost_per_token * 1000000
							: undefined,
					cacheWritesPrice:
						typeof modelInfo.cache_creation_input_token_cost === "number"
							? modelInfo.cache_creation_input_token_cost * 1000000
							: undefined,
					cacheReadsPrice:
						typeof modelInfo.cache_read_input_token_cost === "number"
							? modelInfo.cache_read_input_token_cost * 1000000
							: undefined,
					description: `${modelName} via LiteLLM proxy`,
					...litellmReasoningEffort(modelInfo),
					...litellmTemperature(modelInfo),
				}
			}
		} else {
			// If response.data.data is not in the expected format, consider it an error.
			logger.error("Error fetching LiteLLM models: Unexpected response format", response.data)
			throw new Error("Unexpected response format.")
		}

		return models
	} catch (error: any) {
		logger.error("Error fetching LiteLLM models:", error.message ? error.message : error)
		if (axios.isAxiosError(error) && error.response) {
			throw new Error(
				`Failed to fetch LiteLLM models: ${error.response.status} ${error.response.statusText}. Check base URL and API key.`,
			)
		} else if (axios.isAxiosError(error) && error.request) {
			throw new Error(
				"Failed to fetch LiteLLM models: No response from server. Check LiteLLM server status and base URL.",
			)
		} else {
			throw new Error(`Failed to fetch LiteLLM models: ${error.message || "An unknown error occurred."}`)
		}
	}
}
