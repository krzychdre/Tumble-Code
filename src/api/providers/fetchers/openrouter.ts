import axios from "axios"
import { z } from "zod"

import {
	type ModelInfo,
	isModelParameter,
	OPEN_ROUTER_REASONING_BUDGET_MODELS,
	OPEN_ROUTER_REQUIRED_REASONING_BUDGET_MODELS,
	anthropicModels,
	openAiNativeModels,
} from "@tumble-code/types"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"
import { parseApiPrice } from "@tumble-code/core/browser"
import { logger } from "../../../utils/logging"

/**
 * OpenRouterBaseModel
 */

const openRouterArchitectureSchema = z.object({
	input_modalities: z.array(z.string()).nullish(),
	output_modalities: z.array(z.string()).nullish(),
	tokenizer: z.string().nullish(),
})

const openRouterPricingSchema = z.object({
	prompt: z.string().nullish(),
	completion: z.string().nullish(),
	input_cache_write: z.string().nullish(),
	input_cache_read: z.string().nullish(),
})

const modelRouterBaseModelSchema = z.object({
	name: z.string(),
	description: z.string().optional(),
	context_length: z.number(),
	max_completion_tokens: z.number().nullish(),
	pricing: openRouterPricingSchema.optional(),
})

export type OpenRouterBaseModel = z.infer<typeof modelRouterBaseModelSchema>

/**
 * OpenRouterModel
 */

export const openRouterModelSchema = modelRouterBaseModelSchema.extend({
	id: z.string(),
	architecture: openRouterArchitectureSchema.optional(),
	top_provider: z.object({ max_completion_tokens: z.number().nullish() }).optional(),
	supported_parameters: z.array(z.string()).optional(),
})

export type OpenRouterModel = z.infer<typeof openRouterModelSchema>

/**
 * OpenRouterModelEndpoint
 */

export const openRouterModelEndpointSchema = modelRouterBaseModelSchema.extend({
	provider_name: z.string(),
	tag: z.string().optional(),
})

export type OpenRouterModelEndpoint = z.infer<typeof openRouterModelEndpointSchema>

/**
 * OpenRouterModelsResponse
 */

const openRouterModelsResponseSchema = z.object({
	data: z.array(openRouterModelSchema),
})

type OpenRouterModelsResponse = z.infer<typeof openRouterModelsResponseSchema>

/**
 * OpenRouterModelEndpointsResponse
 */

const openRouterModelEndpointsResponseSchema = z.object({
	data: z.object({
		id: z.string(),
		name: z.string(),
		description: z.string().optional(),
		architecture: openRouterArchitectureSchema.optional(),
		supported_parameters: z.array(z.string()).optional(),
		endpoints: z.array(openRouterModelEndpointSchema),
	}),
})

type OpenRouterModelEndpointsResponse = z.infer<typeof openRouterModelEndpointsResponseSchema>

/**
 * getOpenRouterModels
 */

export async function getOpenRouterModels(options?: ApiHandlerOptions): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}
	const baseURL = options?.openRouterBaseUrl || "https://openrouter.ai/api/v1"

	try {
		const response = await axios.get<OpenRouterModelsResponse>(`${baseURL}/models`)
		const result = openRouterModelsResponseSchema.safeParse(response.data)
		const data = result.success ? result.data.data : response.data.data

		if (!result.success) {
			logger.error("OpenRouter models response is invalid", result.error.format())
		}

		for (const model of data) {
			const { id, architecture, top_provider, supported_parameters = [] } = model

			// Skip models that output images
			if (architecture?.output_modalities?.includes("image")) {
				continue
			}

			const parsedModel = parseOpenRouterModel({
				id,
				model,
				inputModality: architecture?.input_modalities,
				outputModality: architecture?.output_modalities,
				maxTokens: top_provider?.max_completion_tokens,
				supportedParameters: supported_parameters,
			})

			models[id] = parsedModel
		}
	} catch (error) {
		logger.error(`Error fetching OpenRouter models: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`)
	}

	return models
}

/**
 * getOpenRouterModelEndpoints
 */

export async function getOpenRouterModelEndpoints(
	modelId: string,
	options?: ApiHandlerOptions,
): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}
	const baseURL = options?.openRouterBaseUrl || "https://openrouter.ai/api/v1"

	try {
		const response = await axios.get<OpenRouterModelEndpointsResponse>(`${baseURL}/models/${modelId}/endpoints`)
		const result = openRouterModelEndpointsResponseSchema.safeParse(response.data)
		const data = result.success ? result.data.data : response.data.data

		if (!result.success) {
			logger.error("OpenRouter model endpoints response is invalid", result.error.format())
		}

		const { id, architecture, endpoints } = data

		// Skip models that output images
		if (architecture?.output_modalities?.includes("image")) {
			return models
		}

		for (const endpoint of endpoints) {
			models[endpoint.tag ?? endpoint.provider_name] = parseOpenRouterModel({
				id,
				model: endpoint,
				inputModality: architecture?.input_modalities,
				outputModality: architecture?.output_modalities,
				maxTokens: endpoint.max_completion_tokens,
			})
		}
	} catch (error) {
		logger.error(
			`Error fetching OpenRouter model endpoints: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
		)
	}

	return models
}

/**
 * parseOpenRouterModel
 */

export const parseOpenRouterModel = ({
	id,
	model,
	inputModality,
	outputModality,
	maxTokens,
	supportedParameters,
}: {
	id: string
	model: OpenRouterBaseModel
	inputModality: string[] | null | undefined
	outputModality: string[] | null | undefined
	maxTokens: number | null | undefined
	supportedParameters?: string[]
}): ModelInfo => {
	const cacheWritesPrice = model.pricing?.input_cache_write
		? parseApiPrice(model.pricing?.input_cache_write)
		: undefined

	const cacheReadsPrice = model.pricing?.input_cache_read ? parseApiPrice(model.pricing?.input_cache_read) : undefined

	const supportsPromptCache = typeof cacheReadsPrice !== "undefined" // some models support caching but don't charge a cacheWritesPrice, e.g. GPT-5

	const modelInfo: ModelInfo = {
		maxTokens: maxTokens || Math.ceil(model.context_length * 0.2),
		contextWindow: model.context_length,
		supportsImages: inputModality?.includes("image") ?? false,
		supportsPromptCache,
		inputPrice: parseApiPrice(model.pricing?.prompt),
		outputPrice: parseApiPrice(model.pricing?.completion),
		cacheWritesPrice,
		cacheReadsPrice,
		description: model.description,
		supportsReasoningEffort: supportedParameters ? supportedParameters.includes("reasoning") : undefined,
		supportedParameters: supportedParameters ? supportedParameters.filter(isModelParameter) : undefined,
	}

	// An OpenAI model that rejects the `none` effort with a 400 must always reason; the OpenAI
	// table says which ones do. The `-pro` id is the same model run with reasoning.mode "pro".
	const openAiNative = (openAiNativeModels as Record<string, ModelInfo>)[
		id.replace(/^openai\//, "").replace(/-pro$/, "")
	]
	if (id.startsWith("openai/") && openAiNative?.requiredReasoningEffort) {
		modelInfo.supportsReasoningEffort = openAiNative.supportsReasoningEffort
		modelInfo.requiredReasoningEffort = true
		modelInfo.reasoningEffort = openAiNative.reasoningEffort
		modelInfo.supportsTemperature = false
	}

	if (OPEN_ROUTER_REASONING_BUDGET_MODELS.has(id)) {
		modelInfo.supportsReasoningBudget = true
	}

	if (OPEN_ROUTER_REQUIRED_REASONING_BUDGET_MODELS.has(id)) {
		modelInfo.requiredReasoningBudget = true
	}

	// OpenRouter caps output lower than the model does for these ids; take the
	// real limit from the Anthropic catalog entry.
	const anthropicMaxTokensOverrides: Record<string, keyof typeof anthropicModels> = {
		"anthropic/claude-sonnet-4.6": "claude-sonnet-4-6",
		"anthropic/claude-opus-4.5": "claude-opus-4-5-20251101",
		"anthropic/claude-opus-4.6": "claude-opus-4-6",
	}
	const anthropicMaxTokensOverride = anthropicMaxTokensOverrides[id]
	if (anthropicMaxTokensOverride) {
		modelInfo.maxTokens = anthropicModels[anthropicMaxTokensOverride].maxTokens
	}

	// Opus 4.7, Opus 4.8 and the Claude 5 family use the adaptive-thinking contract
	// (binary toggle, the Claude effort levels, no temperature). OpenRouter ids use a dotted version, unlike
	// Anthropic's direct API; the `~...-latest` aliases map to the model they redirect to.
	const adaptiveThinkingAnthropicIds: Record<string, keyof typeof anthropicModels> = {
		"anthropic/claude-opus-4.7": "claude-opus-4-7",
		"anthropic/claude-opus-4.8": "claude-opus-4-8",
		"anthropic/claude-sonnet-5.5": "claude-sonnet-5-5",
		"anthropic/claude-sonnet-5": "claude-sonnet-5",
		"anthropic/claude-opus-5": "claude-opus-5",
		"anthropic/claude-opus-5.5": "claude-opus-5-5",
		"anthropic/claude-fable-5": "claude-fable-5",
		"anthropic/claude-fable-5.1": "claude-fable-5-1",
		"anthropic/claude-fable-5.2": "claude-fable-5-2",
		"anthropic/claude-haiku-5.5": "claude-haiku-5-5",
		"~anthropic/claude-opus-latest": "claude-opus-5-5",
		"~anthropic/claude-sonnet-latest": "claude-sonnet-5-5",
		"~anthropic/claude-fable-latest": "claude-fable-5-2",
		"~anthropic/claude-haiku-latest": "claude-haiku-5-5",
	}
	const adaptiveThinkingAnthropicId = adaptiveThinkingAnthropicIds[id]
	if (adaptiveThinkingAnthropicId) {
		const claude: ModelInfo = anthropicModels[adaptiveThinkingAnthropicId]
		modelInfo.maxTokens = claude.maxTokens
		modelInfo.supportsReasoningEffort = claude.supportsReasoningEffort
		modelInfo.reasoningEffort = claude.reasoningEffort
		modelInfo.supportsReasoningBinary = true
		modelInfo.effortRequiresReasoning = true
		modelInfo.supportsTemperature = false
	}

	// Ensure correct reasoning handling for Claude Haiku 4.5 on OpenRouter
	// Use budget control and disable effort-based reasoning fallback
	if (id === "anthropic/claude-haiku-4.5") {
		modelInfo.supportsReasoningBudget = true
		modelInfo.supportsReasoningEffort = false
	}

	// Set horizon-alpha model to 32k max tokens
	if (id === "openrouter/horizon-alpha") {
		modelInfo.maxTokens = 32768
	}

	// Set horizon-beta model to 32k max tokens
	if (id === "openrouter/horizon-beta") {
		modelInfo.maxTokens = 32768
	}

	return modelInfo
}
