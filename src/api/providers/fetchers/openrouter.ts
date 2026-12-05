import axios from "axios"
import { z } from "zod"

import {
	type ModelInfo,
	isModelParameter,
	OPEN_ROUTER_REASONING_BUDGET_MODELS,
	reasoningEffortExtendedSchema,
	reasoningEffortsExtended,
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

// https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#discovering-per-model-reasoning-options
const openRouterReasoningSchema = z.object({
	mandatory: z.boolean(),
	supported_efforts: z.array(reasoningEffortExtendedSchema).nullish(),
	default_effort: reasoningEffortExtendedSchema.nullish(),
	default_enabled: z.boolean().nullish(),
})

type OpenRouterReasoning = z.infer<typeof openRouterReasoningSchema>

/**
 * OpenRouterModel
 */

export const openRouterModelSchema = modelRouterBaseModelSchema.extend({
	id: z.string(),
	architecture: openRouterArchitectureSchema.optional(),
	top_provider: z.object({ max_completion_tokens: z.number().nullish() }).optional(),
	supported_parameters: z.array(z.string()).optional(),
	// The OpenRouter API routes that serve the model, e.g. "/api/v1/chat/completions". Gateways behind a
	// custom `openRouterBaseUrl` may omit it.
	endpoints: z.array(z.string()).optional(),
	// Omitted for non-reasoning models.
	reasoning: openRouterReasoningSchema.optional(),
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
			const { id, architecture, top_provider, supported_parameters = [], endpoints, reasoning } = model

			// Skip models that output images
			if (architecture?.output_modalities?.includes("image")) {
				continue
			}

			// Skip models this handler cannot call, such as the batch-only `:batch` variants.
			if (endpoints && !endpoints.includes("/api/v1/chat/completions")) {
				continue
			}

			const parsedModel = parseOpenRouterModel({
				id,
				model,
				inputModality: architecture?.input_modalities,
				outputModality: architecture?.output_modalities,
				maxTokens: top_provider?.max_completion_tokens,
				supportedParameters: supported_parameters,
				reasoning,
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

// Opus 4.7, Opus 4.8 and the Claude 5 family use the adaptive-thinking contract: a thinking toggle,
// an effort sent only with thinking on, no temperature. OpenRouter's reasoning object does not say so.
const ADAPTIVE_THINKING_CLAUDE_IDS = new Set([
	"anthropic/claude-opus-4.7",
	"anthropic/claude-opus-4.8",
	"anthropic/claude-sonnet-5.5",
	"anthropic/claude-sonnet-5",
	"anthropic/claude-opus-5",
	"anthropic/claude-opus-5.5",
	"anthropic/claude-fable-5",
	"anthropic/claude-fable-5.1",
	"anthropic/claude-fable-5.2",
	"anthropic/claude-haiku-5.5",
	"~anthropic/claude-opus-latest",
	"~anthropic/claude-sonnet-latest",
	"~anthropic/claude-fable-latest",
	"~anthropic/claude-haiku-latest",
])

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
	reasoning,
}: {
	id: string
	model: OpenRouterBaseModel
	inputModality: string[] | null | undefined
	outputModality: string[] | null | undefined
	maxTokens: number | null | undefined
	supportedParameters?: string[]
	/** Only the models list has it; endpoint records get it from the parent model (modelEndpointCache). */
	reasoning?: OpenRouterReasoning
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

	const adaptiveThinkingClaude = ADAPTIVE_THINKING_CLAUDE_IDS.has(id)

	// Claude switches reasoning off with the thinking toggle (budget or adaptive), so its effort list
	// keeps the levels only.
	const budgetModel = OPEN_ROUTER_REASONING_BUDGET_MODELS.has(id)
	const thinkingToggle = adaptiveThinkingClaude || budgetModel

	// OpenRouter's effort levels per model. "none" (listed only where reasoning is optional) is sent as
	// `effort: "none"`, which turns reasoning off. The default is what OpenRouter does without a setting:
	// off where `default_enabled` is false, else `default_effort`; it is shown and sent while the user
	// has picked nothing.
	const efforts = reasoning?.supported_efforts
	if (reasoning && efforts) {
		const levels = reasoningEffortsExtended.filter((level) => efforts.includes(level))
		modelInfo.requiredReasoningEffort = reasoning.mandatory
		if (thinkingToggle) {
			modelInfo.supportsReasoningEffort = levels.filter((level) => level !== "none")
			// Adaptive Claude only shows it as the model default (getOpenRouterReasoning sends a picked level only).
			if (reasoning.mandatory || adaptiveThinkingClaude) {
				modelInfo.reasoningEffort = reasoning.default_effort ?? undefined
			}
		} else {
			modelInfo.supportsReasoningEffort = levels
			modelInfo.reasoningEffort =
				reasoning.default_enabled === false ? "none" : (reasoning.default_effort ?? undefined)
		}
	} else if (reasoning && !reasoning.mandatory && !thinkingToggle) {
		// No published levels: the generic ones, with "medium" standing for OpenRouter's default when on.
		modelInfo.supportsReasoningEffort = ["none", "low", "medium", "high"]
		modelInfo.reasoningEffort = reasoning.default_enabled === false ? "none" : "medium"
	}

	if (budgetModel) {
		modelInfo.supportsReasoningBudget = true
	}

	if (adaptiveThinkingClaude) {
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
