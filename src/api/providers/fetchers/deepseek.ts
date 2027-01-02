import type { ModelRecord } from "@tumble-code/types"
import { deepSeekModelAliases, deepSeekModels, DEEP_SEEK_DEFAULT_TEMPERATURE } from "@tumble-code/types"

import { DEFAULT_HEADERS } from "../constants"
import { logger } from "../../../utils/logging"

/**
 * Fetches available models from the DeepSeek API and merges them with known specs.
 *
 * The DeepSeek /models endpoint only returns basic model IDs without pricing
 * or context window info, so we merge the API response with the static
 * `deepSeekModels` map for known models. Unknown models get sensible defaults.
 */
export async function getDeepSeekModels(baseUrl?: string, apiKey?: string): Promise<ModelRecord> {
	const normalizedBase = (baseUrl || "https://api.deepseek.com").replace(/\/+$/, "").replace(/\/v1$/, "")
	const url = `${normalizedBase}/models`

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...DEFAULT_HEADERS,
	}

	if (apiKey) {
		headers["Authorization"] = `Bearer ${apiKey}`
	}

	const controller = new AbortController()
	const timeoutId = setTimeout(() => controller.abort(), 10000)

	try {
		const response = await fetch(url, {
			headers,
			signal: controller.signal,
		})

		if (!response.ok) {
			let errorBody = ""
			try {
				errorBody = await response.text()
			} catch {
				errorBody = "(unable to read response body)"
			}

			logger.error(`[getDeepSeekModels] HTTP error:`, {
				status: response.status,
				statusText: response.statusText,
				url,
				body: errorBody,
			})

			throw new Error(`HTTP ${response.status}: ${response.statusText}`)
		}

		const data = await response.json()

		if (!data?.data || !Array.isArray(data.data)) {
			logger.error("[getDeepSeekModels] Unexpected response format:", data)
			throw new Error("Failed to fetch DeepSeek models: Unexpected response format.")
		}

		// Use null-prototype object to prevent prototype pollution
		const models: ModelRecord = Object.create(null)

		for (const model of data.data) {
			const modelId = typeof model.id === "string" && model.id ? model.id : null
			if (!modelId) continue

			// A legacy name DeepSeek still serves is described by the model it aliases.
			const catalogId = Object.hasOwn(deepSeekModelAliases, modelId)
				? deepSeekModelAliases[modelId as keyof typeof deepSeekModelAliases]
				: modelId
			const knownSpecs = Object.hasOwn(deepSeekModels, catalogId)
				? deepSeekModels[catalogId as keyof typeof deepSeekModels]
				: undefined

			if (knownSpecs) {
				models[modelId] = { ...knownSpecs }
			} else {
				// An unknown model is priced like the flash tier, the cheapest
				// line-up rate, so costs are not understated.
				models[modelId] = {
					maxTokens: 8192,
					contextWindow: 128_000,
					supportsImages: false,
					supportsPromptCache: true,
					inputPrice: 0.3,
					outputPrice: 1.2,
					cacheWritesPrice: 0.3,
					cacheReadsPrice: 0.006,
					defaultTemperature: DEEP_SEEK_DEFAULT_TEMPERATURE,
					description: `DeepSeek model: ${modelId}`,
				}
			}
		}

		return models
	} finally {
		clearTimeout(timeoutId)
	}
}
