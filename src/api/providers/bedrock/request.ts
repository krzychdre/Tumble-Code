/**
 * Builders for the Bedrock ConverseStream request, split out of AwsBedrockHandler.createMessage.
 * Every function is pure apart from the info logs that createMessage always wrote, so each piece
 * of the payload (messages with prompt-cache points, thinking config, inference config, betas,
 * tools, service tier) can be tested on its own.
 */
import * as crypto from "node:crypto"
import type {
	ContentBlock,
	Message,
	ServiceTier,
	ServiceTierType,
	SystemContentBlock,
	Tool,
	ToolChoice,
	ToolConfiguration,
} from "@aws-sdk/client-bedrock-runtime"
import type OpenAI from "openai"
import type { Anthropic } from "@anthropic-ai/sdk"

import {
	type ModelInfo,
	type ProviderSettings,
	type BedrockModelId,
	type BedrockServiceTier,
	type BedrockReasoningField,
	BEDROCK_INFERENCE_PROFILES,
	BEDROCK_REASONING_REQUESTS,
	BEDROCK_REGION_NAME_GEO_PREFIXES,
	BEDROCK_SERVICE_TIER_MODEL_IDS,
	bedrockModels,
} from "@tumble-code/types"

import { logger } from "../../../utils/logging"
import { type AnthropicReasoningParams, getClaudeThinking } from "../../transform/reasoning"
import { normalizeToolSchema } from "../../../utils/json-schema"
import { MultiPointStrategy } from "../../transform/cache-strategy/multi-point-strategy"
import type { CachePointPlacement, ModelInfo as CacheModelInfo } from "../../transform/cache-strategy/types"
import { convertToBedrockConverseMessages as sharedConverter } from "../../transform/bedrock-converse-format"

export interface BedrockInferenceConfig {
	maxTokens?: number
	temperature?: number
}

// Thinking configuration, Anthropic betas and other model-specific parameters
export interface BedrockAdditionalModelFields {
	thinking?: AnthropicReasoningParams
	output_config?: {
		effort: string
	}
	anthropic_beta?: string[]
	reasoningConfig?: { type: "enabled"; maxReasoningEffort: string }
	reasoning_effort?: string
	[key: string]: any // Index signature to be compatible with DocumentType
}

interface BedrockPayload {
	modelId: BedrockModelId | string
	messages: Message[]
	system?: SystemContentBlock[]
	inferenceConfig: BedrockInferenceConfig
	additionalModelRequestFields?: BedrockAdditionalModelFields
	toolConfig?: ToolConfiguration
}

// The service tier is the top-level `serviceTier: { type }` of Converse, not part of
// additionalModelRequestFields: https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ServiceTier.html
export type BedrockPayloadWithServiceTier = BedrockPayload & {
	serviceTier?: ServiceTier
}

const SERVICE_TIER_TYPES = {
	STANDARD: "default",
	FLEX: "flex",
	PRIORITY: "priority",
} as const satisfies Record<BedrockServiceTier, ServiceTierType>

/** The model as AwsBedrockHandler.getModel() resolves it. */
export interface BedrockRequestModel {
	id: BedrockModelId | string
	info: ModelInfo
	maxTokens?: number
	temperature?: number
	reasoning?: any
	reasoningBudget?: number
}

/**
 * The id to send for a model chosen by id from `region`. A listed model gets its global profile when the user enabled
 * global inference, the geographic profile of the Region when the user enabled cross-Region inference or when the
 * Region does not serve the bare id, otherwise (or with no profile for the Region) the bare id. An unlisted id gets
 * the geography guessed from the Region name, only with cross-Region inference on.
 */
export function inferenceModelId(
	baseModelId: string,
	region: string,
	settings: Pick<ProviderSettings, "awsUseGlobalInference" | "awsUseCrossRegionInference">,
): string {
	if (!(baseModelId in bedrockModels)) {
		const guessed = BEDROCK_REGION_NAME_GEO_PREFIXES.find(([pattern]) => region.startsWith(pattern))?.[1]
		return settings.awsUseCrossRegionInference && guessed ? `${guessed}.${baseModelId}` : baseModelId
	}
	const profiles = BEDROCK_INFERENCE_PROFILES[baseModelId as BedrockModelId] ?? {}
	if (settings.awsUseGlobalInference && profiles.global) {
		return `global.${baseModelId}`
	}
	const geo = Object.entries(profiles.geo ?? {}).find(([, sourceRegions]) => sourceRegions.includes(region))?.[0]
	const servedInRegion = profiles.inRegion?.includes(region)
	return geo && (settings.awsUseCrossRegionInference || !servedInRegion) ? `${geo}.${baseModelId}` : baseModelId
}

/** Key under which the prompt-cache point placements of a conversation are remembered. */
export function buildConversationId(messages: Anthropic.Messages.MessageParam[]): string {
	if (messages.length === 0) {
		return "default_conversation"
	}
	const first = messages[0]
	if (typeof first.content === "string") {
		return `conv_${first.role}_${first.content.substring(0, 20)}`
	}
	let firstText: string | undefined
	for (const block of first.content) {
		if (block.type === "text" && typeof block.text === "string") {
			firstText = block.text
			break
		}
	}
	const digest = crypto.createHash("sha256").update(JSON.stringify(first.content)).digest("hex").slice(0, 12)
	const snippet = firstText !== undefined ? firstText.substring(0, 20) : "blocks"
	return `conv_${first.role}_${snippet}_${digest}`
}

/** Bedrock model entries carry `cachableFields`, which the shared ModelInfo schema does not declare. */
type BedrockCachableModelInfo = ModelInfo & { cachableFields?: readonly string[] }

export function supportsAwsPromptCache(modelConfig: {
	id: BedrockModelId | string
	info: ModelInfo
}): boolean | undefined {
	// The cachableFields property is not part of the ModelInfo type in schemas
	// but it's used in the bedrockModels object
	return (
		modelConfig?.info?.supportsPromptCache &&
		(modelConfig?.info as BedrockCachableModelInfo | undefined)?.cachableFields &&
		((modelConfig?.info as BedrockCachableModelInfo | undefined)?.cachableFields?.length ?? 0) > 0
	)
}

/**
 * Convert Anthropic messages to Bedrock Converse format and, with prompt caching on, add the
 * cache points chosen by the multi-point strategy. `placements` is what the caller keeps per
 * conversation and passes back as `previousPlacements` on the next request.
 */
export function convertToConverseMessages(options: {
	messages: Anthropic.Messages.MessageParam[] | { role: string; content: string }[]
	systemPrompt?: string
	usePromptCache: boolean
	modelInfo?: any
	previousPlacements?: CachePointPlacement[]
}): { system: SystemContentBlock[]; messages: Message[]; placements: CachePointPlacement[] | undefined } {
	const { messages, systemPrompt, usePromptCache, modelInfo, previousPlacements } = options

	// First convert messages using shared converter for proper image handling
	const convertedMessages = sharedConverter(messages as Anthropic.Messages.MessageParam[])

	if (!usePromptCache) {
		return {
			system: systemPrompt ? [{ text: systemPrompt } as SystemContentBlock] : [],
			messages: convertedMessages,
			placements: undefined,
		}
	}

	// Convert model info to expected format for cache strategy
	const cacheModelInfo: CacheModelInfo = {
		maxTokens: modelInfo?.maxTokens || 8192,
		contextWindow: modelInfo?.contextWindow || 200_000,
		supportsPromptCache: modelInfo?.supportsPromptCache || false,
		maxCachePoints: modelInfo?.maxCachePoints || 0,
		minTokensPerCachePoint: modelInfo?.minTokensPerCachePoint || 50,
		cachableFields: modelInfo?.cachableFields || [],
	}

	const strategy = new MultiPointStrategy({
		modelInfo: cacheModelInfo,
		systemPrompt,
		messages: messages as Anthropic.Messages.MessageParam[],
		usePromptCache,
		previousCachePointPlacements: previousPlacements,
	})
	const cacheResult = strategy.determineOptimalCachePoints()

	// Apply cache points to the properly converted messages
	const messagesWithCache = convertedMessages.map((msg, index) => {
		const placement = cacheResult.messageCachePointPlacements?.find((p) => p.index === index)
		if (placement) {
			return {
				...msg,
				content: [...(msg.content || []), { cachePoint: { type: "default" } } as ContentBlock],
			}
		}
		return msg
	})

	return {
		system: cacheResult.system,
		messages: messagesWithCache,
		placements: cacheResult.messageCachePointPlacements,
	}
}

export function buildInferenceConfig(
	model: Pick<BedrockRequestModel, "info" | "maxTokens" | "temperature">,
	reasoning: Pick<BedrockReasoning, "omitTemperature" | "omitMaxTokens">,
	fallbackTemperature: number,
): BedrockInferenceConfig {
	return {
		...(reasoning.omitMaxTokens ? {} : { maxTokens: model.maxTokens || (model.info.maxTokens as number) }),
		// Claude 4.7 and later (and GPT-6) reject temperature; older Claude models reject it with thinking on.
		...(reasoning.omitTemperature || model.info.supportsTemperature === false
			? {}
			: { temperature: model.temperature ?? fallbackTemperature }),
	}
}

/** Thinking and effort fields (getClaudeThinking), or undefined when neither applies. */
function buildThinkingFields(
	model: BedrockRequestModel,
	settings: ProviderSettings,
): BedrockAdditionalModelFields | undefined {
	const { thinking, effort } = getClaudeThinking({
		model: model.info,
		settings,
		reasoningBudget: model.reasoningBudget,
	})
	if (!thinking && !effort) {
		return undefined
	}
	if (thinking) {
		logger.info("Thinking configured for Bedrock request", { ctx: "bedrock", modelId: model.id, thinking })
	}
	return {
		...(thinking ? { thinking } : {}),
		...(effort ? { output_config: { effort } } : {}),
	}
}

/** Thinking on (adaptive or a budget), which older Claude models do not combine with temperature. */
function isThinkingOn(fields: BedrockAdditionalModelFields | undefined): boolean {
	return fields?.thinking?.type === "adaptive" || fields?.thinking?.type === "enabled"
}

/** The reasoning part of a request and the inferenceConfig members the model rejects with it. */
export interface BedrockReasoning {
	fields: BedrockAdditionalModelFields | undefined
	omitTemperature: boolean
	omitMaxTokens: boolean
}

/** The request for a level of a non-Claude model, per BEDROCK_REASONING_REQUESTS field. */
const LEVEL_REQUESTS: Record<BedrockReasoningField, (level: string) => BedrockReasoning> = {
	// Nova 2 rejects temperature, topP and maxTokens with the "high" level.
	reasoningConfig: (level) => ({
		fields: { reasoningConfig: { type: "enabled", maxReasoningEffort: level } },
		omitTemperature: level === "high",
		omitMaxTokens: level === "high",
	}),
	reasoning_effort: (level) => ({
		fields: { reasoning_effort: level },
		omitTemperature: false,
		omitMaxTokens: false,
	}),
}

/**
 * The reasoning fields for the model whose catalog id is `catalogModelId`. A model in BEDROCK_REASONING_REQUESTS
 * gets the level the user chose, if the model lists it; an unset level sends nothing, so the model's default
 * applies. Every other model gets Claude's thinking and effort.
 */
export function buildReasoning(
	model: BedrockRequestModel,
	catalogModelId: string,
	settings: ProviderSettings,
): BedrockReasoning {
	const field = BEDROCK_REASONING_REQUESTS[catalogModelId as BedrockModelId]
	if (!field) {
		const fields = buildThinkingFields(model, settings)
		return { fields, omitTemperature: isThinkingOn(fields), omitMaxTokens: false }
	}
	const level = settings.reasoningEffort
	const levels = model.info.supportsReasoningEffort as readonly string[]
	if (!level || level === "disable" || !levels.includes(level)) {
		return { fields: undefined, omitTemperature: false, omitMaxTokens: false }
	}
	return LEVEL_REQUESTS[field](level)
}

/** The additionalModelRequestFields entry for Converse. */
export function additionalFieldsPayload(
	fields: BedrockAdditionalModelFields | undefined,
): Pick<BedrockPayload, "additionalModelRequestFields"> {
	return {
		...(fields && { additionalModelRequestFields: fields }),
	}
}

/** anthropic_beta values for the model (base id, without cross-region prefix). */
export function buildAnthropicBetas(baseModelId: string): string[] {
	const betas: string[] = []

	// Fine-grained tool streaming. The Anthropic API's per-tool `eager_input_streaming` replaces this header,
	// but Converse's ToolSpecification has no such member, so the header is the only form Converse carries.
	if (baseModelId.includes("claude")) {
		betas.push("fine-grained-tool-streaming-2025-05-14")
	}

	return betas
}

/** The configured service tier when the model supports one, otherwise a falsy value. */
export function resolveServiceTier(baseModelId: string, serviceTier: BedrockServiceTier | undefined) {
	return serviceTier && (BEDROCK_SERVICE_TIER_MODEL_IDS as readonly string[]).includes(baseModelId)
		? serviceTier
		: undefined
}

/**
 * Convert OpenAI tool definitions to Bedrock Converse format.
 * Transforms JSON Schema to the draft 2020-12 compliant format required by Claude models.
 */
export function convertToolsForBedrock(tools: OpenAI.Chat.ChatCompletionTool[]): Tool[] {
	return tools
		.filter((tool) => tool.type === "function")
		.map(
			(tool) =>
				({
					toolSpec: {
						name: tool.function.name,
						description: tool.function.description,
						inputSchema: {
							// Normalize schema to JSON Schema draft 2020-12 compliant format
							// This converts type: ["T", "null"] to anyOf: [{type: "T"}, {type: "null"}]
							json: normalizeToolSchema(tool.function.parameters as Record<string, unknown>),
						},
					},
				}) as Tool,
		)
}

/** Convert OpenAI tool_choice to Bedrock ToolChoice format. */
export function convertToolChoiceForBedrock(
	toolChoice: OpenAI.Chat.ChatCompletionCreateParams["tool_choice"],
): ToolChoice | undefined {
	if (!toolChoice) {
		// Default to auto - model decides whether to use tools
		return { auto: {} } as ToolChoice
	}

	if (typeof toolChoice === "string") {
		switch (toolChoice) {
			case "none":
				return undefined // Bedrock doesn't have "none", just omit tools
			case "auto":
				return { auto: {} } as ToolChoice
			case "required":
				return { any: {} } as ToolChoice // Model must use at least one tool
			default:
				return { auto: {} } as ToolChoice
		}
	}

	// Handle object form { type: "function", function: { name: string } }
	if (typeof toolChoice === "object" && "function" in toolChoice) {
		return {
			tool: {
				name: toolChoice.function.name,
			},
		} as ToolChoice
	}

	return { auto: {} } as ToolChoice
}

/** The complete ConverseStream command input. */
export function buildConverseStreamPayload(options: {
	model: BedrockRequestModel
	/** model id without cross-region or global prefix */
	baseModelId: string
	settings: ProviderSettings
	reasoning: BedrockReasoning
	formatted: { system: SystemContentBlock[]; messages: Message[] }
	toolConfig?: ToolConfiguration
}): BedrockPayloadWithServiceTier {
	const { model, baseModelId, settings, reasoning, formatted, toolConfig } = options

	const inferenceConfig = buildInferenceConfig(model, reasoning, settings.modelTemperature as number)

	const serviceTier = resolveServiceTier(baseModelId, settings.awsBedrockServiceTier)
	if (serviceTier) {
		logger.info("Service tier specified for Bedrock request", {
			ctx: "bedrock",
			modelId: model.id,
			serviceTier: settings.awsBedrockServiceTier,
		})
	}

	const anthropicBetas = buildAnthropicBetas(baseModelId)

	return {
		modelId: model.id,
		messages: formatted.messages,
		system: formatted.system,
		inferenceConfig,
		...additionalFieldsPayload(
			anthropicBetas.length > 0 ? { ...reasoning.fields, anthropic_beta: anthropicBetas } : reasoning.fields,
		),
		...(toolConfig?.tools && toolConfig.tools.length > 0 ? { toolConfig } : {}),
		...(serviceTier && { serviceTier: { type: SERVICE_TIER_TYPES[serviceTier] } }),
	}
}
