import axios from "axios"
import pLimit from "p-limit"
import { ModelInfo, ollamaDefaultModelInfo, isReasoningEffortExtended } from "@tumble-code/types"
import { z } from "zod"
import { logger } from "../../../utils/logging"
import { CONTROL_REQUEST_TIMEOUT_MS } from "../utils/timeout-config"

const OLLAMA_SHOW_CONCURRENCY = 6

export function getErrorCode(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null && "code" in error) {
		const code = (error as { code?: unknown }).code
		return typeof code === "string" ? code : undefined
	}
	return undefined
}

export function normalizeOllamaBaseUrl(baseUrl?: string): string {
	const raw = !baseUrl ? "http://localhost:11434" : baseUrl
	return raw.replace(/\/+$/, "")
}

const OllamaModelDetailsSchema = z.object({
	family: z.string(),
	families: z.array(z.string()).nullable().optional(),
	format: z.string().optional(),
	parameter_size: z.string(),
	parent_model: z.string().optional(),
	quantization_level: z.string().optional(),
})

const OllamaModelSchema = z.object({
	details: OllamaModelDetailsSchema,
	digest: z.string().optional(),
	model: z.string(),
	modified_at: z.string().optional(),
	name: z.string(),
	size: z.number().optional(),
})

// https://docs.ollama.com/api-reference/show-model-details.md: booleans are on/off, strings are model-defined levels.
const OllamaThinkingSchema = z.object({
	values: z.array(z.union([z.boolean(), z.string()])),
	default: z.union([z.boolean(), z.string()]),
})

const OllamaModelInfoResponseSchema = z.object({
	modelfile: z.string().optional(),
	parameters: z.string().optional(),
	template: z.string().optional(),
	details: OllamaModelDetailsSchema,
	model_info: z.record(z.string(), z.unknown()),
	capabilities: z.array(z.string()).optional(),
	thinking: OllamaThinkingSchema.optional(),
})

const OllamaModelsResponseSchema = z.object({
	models: z.array(OllamaModelSchema),
})

type OllamaModelsResponse = z.infer<typeof OllamaModelsResponseSchema>

type OllamaModelInfoResponse = z.infer<typeof OllamaModelInfoResponseSchema>

type OllamaThinking = z.infer<typeof OllamaThinkingSchema>

/**
 * The settings controls for a model's `thinking` metadata: its named levels (with "disable" when
 * `false` is a value), or the on/off toggle when it has only booleans. Level names outside our
 * set cannot be stored in a profile and are not offered.
 */
function ollamaReasoningInfo(
	thinking: OllamaThinking | undefined,
): Pick<ModelInfo, "supportsReasoningEffort" | "reasoningEffort" | "supportsReasoningBinary"> {
	if (!thinking) {
		return {}
	}

	const levels = thinking.values.filter(isReasoningEffortExtended)
	if (levels.length > 0) {
		return {
			supportsReasoningEffort: thinking.values.includes(false) ? ["disable", ...levels] : levels,
			reasoningEffort: levels.find((level) => level === thinking.default),
		}
	}

	return thinking.values.includes(true) && thinking.values.includes(false) ? { supportsReasoningBinary: true } : {}
}

export const parseOllamaModel = (rawModel: OllamaModelInfoResponse): ModelInfo | null => {
	const contextKey = Object.keys(rawModel.model_info).find((k) => k.includes("context_length"))
	const contextWindow =
		contextKey && typeof rawModel.model_info[contextKey] === "number" ? rawModel.model_info[contextKey] : undefined

	// Filter out models that don't support tools. Models without tool capability won't work.
	const supportsTools = rawModel.capabilities?.includes("tools") ?? false
	if (!supportsTools) {
		return null
	}

	const modelInfo: ModelInfo = Object.assign({}, ollamaDefaultModelInfo, {
		description: `Family: ${rawModel.details.family}, Context: ${contextWindow}, Size: ${rawModel.details.parameter_size}`,
		contextWindow: contextWindow || ollamaDefaultModelInfo.contextWindow,
		supportsPromptCache: true,
		supportsImages: rawModel.capabilities?.includes("vision"),
		maxTokens: contextWindow || ollamaDefaultModelInfo.contextWindow,
		...ollamaReasoningInfo(rawModel.thinking),
	})

	return modelInfo
}

export async function getOllamaModelInfo(
	baseUrl = "http://localhost:11434",
	apiKey: string | undefined,
	modelName: string,
): Promise<ModelInfo | null> {
	baseUrl = normalizeOllamaBaseUrl(baseUrl)
	if (!modelName || !URL.canParse(baseUrl)) {
		return null
	}

	const headers: Record<string, string> = {}
	if (apiKey) {
		headers["Authorization"] = `Bearer ${apiKey}`
	}

	try {
		const response = await axios.post<OllamaModelInfoResponse>(
			`${baseUrl}/api/show`,
			{ model: modelName },
			{ headers, timeout: CONTROL_REQUEST_TIMEOUT_MS },
		)
		const parsed = OllamaModelInfoResponseSchema.safeParse(response.data)
		if (!parsed.success) {
			logger.error(`Error parsing Ollama model info response: ${JSON.stringify(parsed.error, null, 2)}`)
			return null
		}
		return parseOllamaModel(parsed.data)
	} catch (error: unknown) {
		if (getErrorCode(error) === "ECONNREFUSED") {
			logger.warn(`Failed connecting to Ollama at ${baseUrl}`)
		} else {
			logger.error(
				`Error fetching Ollama model info for ${modelName}: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
			)
		}
		return null
	}
}

export async function getOllamaModels(
	baseUrl = "http://localhost:11434",
	apiKey?: string,
): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}

	// clearing the input can leave an empty string; use the default in that case
	baseUrl = normalizeOllamaBaseUrl(baseUrl)

	try {
		if (!URL.canParse(baseUrl)) {
			return models
		}

		// Prepare headers with optional API key
		const headers: Record<string, string> = {}
		if (apiKey) {
			headers["Authorization"] = `Bearer ${apiKey}`
		}

		const response = await axios.get<OllamaModelsResponse>(`${baseUrl}/api/tags`, {
			headers,
			timeout: CONTROL_REQUEST_TIMEOUT_MS,
		})
		const parsedResponse = OllamaModelsResponseSchema.safeParse(response.data)
		if (parsedResponse.success) {
			const limit = pLimit(OLLAMA_SHOW_CONCURRENCY)
			const modelInfoPromises = parsedResponse.data.models.map((ollamaModel) =>
				limit(() =>
					axios
						.post<OllamaModelInfoResponse>(
							`${baseUrl}/api/show`,
							{
								model: ollamaModel.model,
							},
							{ headers, timeout: CONTROL_REQUEST_TIMEOUT_MS },
						)
						.then((ollamaModelInfo) => {
							const parsedInfo = OllamaModelInfoResponseSchema.safeParse(ollamaModelInfo.data)
							if (!parsedInfo.success) {
								logger.error(
									`Error parsing Ollama /api/show response for ${ollamaModel.name}: ${JSON.stringify(parsedInfo.error, null, 2)}`,
								)
								return
							}
							const modelInfo = parseOllamaModel(parsedInfo.data)
							// Only include models that support native tools
							if (modelInfo) {
								models[ollamaModel.name] = modelInfo
							}
						}),
				),
			)

			await Promise.allSettled(modelInfoPromises)
		} else {
			logger.error(`Error parsing Ollama models response: ${JSON.stringify(parsedResponse.error, null, 2)}`)
		}
	} catch (error: unknown) {
		if (getErrorCode(error) === "ECONNREFUSED") {
			logger.warn(`Failed connecting to Ollama at ${baseUrl}`)
		} else {
			logger.error(`Error fetching Ollama models: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`)
		}
	}

	return models
}
