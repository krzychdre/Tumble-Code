import type OpenAI from "openai"
import type { Anthropic } from "@anthropic-ai/sdk"
import {
	GoogleGenAI,
	type GenerateContentResponseUsageMetadata,
	type GenerateContentParameters,
	type GenerateContentConfig,
	type GroundingMetadata,
	FunctionCallingConfigMode,
} from "@google/genai"
import { type ModelInfo, selectGeminiModel, ApiProviderError } from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"
import { calculateApiCost, selectTierPrices } from "@tumble-code/core/browser"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import {
	convertAnthropicMessageToGemini,
	mergeConsecutiveGeminiContents,
	type ThoughtSignatureContentBlock,
} from "../transform/gemini-format"
import { t } from "i18next"
import type { ApiStream, GroundingSource } from "../transform/stream"
import { getModelParams } from "../transform/model-params"
import type { GeminiThinkingLevel } from "../transform/reasoning"

import type { CompletionResult, SingleCompletionHandler, ApiHandlerCreateMessageMetadata } from "../index"
import { geminiCompletionUsage } from "./utils/completion-usage"
import { BaseProvider } from "./base-provider"
import { parseVertexJsonCredentials } from "./utils/vertex-credentials"
import { handleProviderError } from "./utils/error-handler"
import { withoutThinkingSuffix } from "./utils/thinking-suffix"

type GeminiHandlerOptions = ApiHandlerOptions & {
	isVertex?: boolean
}

// Gemini documents function declaration schemas as a selected OpenAPI-style
// subset with single-value `type` plus `nullable`. In practice, third-party
// MCP schemas often include broader JSON Schema metadata/composition that has
// produced opaque INVALID_ARGUMENT responses. Keep the outbound schema narrow.
const GEMINI_SCHEMA_COMPATIBILITY_DROP_KEYS = new Set([
	"$schema",
	"$id",
	"$defs",
	"additionalProperties",
	"default",
	"definitions",
	"const",
	"examples",
	"$comment",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"patternProperties",
	"propertyNames",
	"if",
	"then",
	"else",
	"unevaluatedProperties",
])

const ABNORMAL_GEMINI_FINISH_REASONS = new Set([
	"MALFORMED_FUNCTION_CALL",
	"SAFETY",
	"RECITATION",
	"PROHIBITED_CONTENT",
	"BLOCKLIST",
	"SPII",
])

const GEMINI_REASONING_ORDER: readonly GeminiThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh"]

function pickLowestGeminiThinkingLevel(info: ModelInfo): GeminiThinkingLevel | undefined {
	const supported = info.supportsReasoningEffort
	if (!Array.isArray(supported)) {
		return undefined
	}
	return GEMINI_REASONING_ORDER.find((level) => supported.includes(level))
}

function sanitizeSchemaForGemini(
	schema: unknown,
	defs?: Record<string, unknown>,
	activeRefs: Set<string> = new Set(),
): unknown {
	if (!schema || typeof schema !== "object") {
		return schema
	}

	if (Array.isArray(schema)) {
		return schema.map((item) => sanitizeSchemaForGemini(item, defs, activeRefs))
	}

	const source = schema as Record<string, unknown>

	// Extract $defs / definitions from the root schema on the first call so
	// they can be used to resolve $ref entries encountered deeper in the tree.
	const resolvedDefs = defs ?? ((source.$defs ?? source.definitions) as Record<string, unknown> | undefined)

	// Resolve local JSON Pointer $ref before any other processing.
	// Without this, dropping $defs leaves dangling references that Gemini rejects.
	if (typeof source.$ref === "string" && resolvedDefs) {
		const match = source.$ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/)
		if (match) {
			const resolved = resolvedDefs[match[1]]
			if (resolved !== undefined) {
				// Recursive MCP schemas are valid JSON Schema but not something Gemini
				// can consume directly. Stop at the recursive edge so we still send a
				// finite, serializable schema instead of overflowing the stack.
				if (activeRefs.has(match[1])) {
					return {}
				}

				activeRefs.add(match[1])
				try {
					return sanitizeSchemaForGemini(resolved, resolvedDefs, activeRefs)
				} finally {
					activeRefs.delete(match[1])
				}
			}
		}
	}

	const result: Record<string, unknown> = {}
	let nullable = source.nullable === true

	const composition = source.anyOf ?? source.oneOf
	if (Array.isArray(composition)) {
		const variants = composition.filter((variant) => {
			return variant && typeof variant === "object" && !Array.isArray(variant)
				? (variant as Record<string, unknown>).type !== "null"
				: true
		})
		nullable = nullable || variants.length < composition.length
		Object.assign(result, sanitizeSchemaForGemini(variants[0] ?? {}, resolvedDefs, activeRefs))
	}

	if (Array.isArray(source.allOf)) {
		for (const variant of source.allOf) {
			const sanitized = sanitizeSchemaForGemini(variant, resolvedDefs, activeRefs)
			if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
				const s = sanitized as Record<string, unknown>
				// Deep-merge properties so later allOf fragments don't overwrite
				// earlier ones (last-write-wins Object.assign drops prior keys).
				if (s.properties && typeof s.properties === "object") {
					result.properties = {
						...(result.properties as Record<string, unknown> | undefined),
						...(s.properties as Record<string, unknown>),
					}
				}
				if (Array.isArray(s.required)) {
					const existing = Array.isArray(result.required) ? (result.required as string[]) : []
					result.required = [...new Set([...existing, ...(s.required as string[])])]
				}
				const { properties: _p, required: _r, ...rest } = s
				Object.assign(result, rest)
			}
		}
	}

	for (const [key, value] of Object.entries(source)) {
		if (GEMINI_SCHEMA_COMPATIBILITY_DROP_KEYS.has(key) || key === "anyOf" || key === "oneOf" || key === "allOf") {
			continue
		}

		if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
			// Iterate the property map directly so that property names that happen
			// to match schema keywords (e.g. "default", "additionalProperties") are
			// preserved as-is; only each property's schema value is sanitized.
			const sanitizedProperties: Record<string, unknown> = {}
			for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
				sanitizedProperties[propName] = sanitizeSchemaForGemini(propSchema, resolvedDefs, activeRefs)
			}
			result.properties = {
				...(result.properties as Record<string, unknown> | undefined),
				...sanitizedProperties,
			}
			continue
		}

		if (key === "required" && Array.isArray(value)) {
			const existing = Array.isArray(result.required) ? (result.required as string[]) : []
			result.required = [
				...new Set([...existing, ...value.filter((item): item is string => typeof item === "string")]),
			]
			continue
		}

		if (key === "type" && Array.isArray(value)) {
			const nonNullTypes = value.filter((item) => item !== "null")
			if (nonNullTypes.length > 0) {
				result.type = nonNullTypes[0]
			}
			nullable = nullable || nonNullTypes.length < value.length
			continue
		}

		result[key] = sanitizeSchemaForGemini(value, resolvedDefs, activeRefs)
	}

	if (nullable) {
		result.nullable = true
	}

	return result
}

export class GeminiHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions

	private client: GoogleGenAI
	private thoughtSignatures: ThoughtSignatureContentBlock[] = []
	private lastResponseId?: string
	private toolCallSequence = 0
	private readonly nativeToolCallIds = new Set<string>()
	protected readonly providerName: string
	protected readonly isVertex: boolean

	constructor({ isVertex, ...options }: GeminiHandlerOptions) {
		super()

		this.options = options
		this.isVertex = Boolean(isVertex)
		this.providerName = this.isVertex ? "Vertex" : "Gemini"

		const project = this.options.vertexProjectId ?? "not-provided"
		const location = this.options.vertexRegion ?? "not-provided"
		const apiKey = this.options.geminiApiKey ?? "not-provided"

		const parsedVertexCredentials = this.isVertex
			? parseVertexJsonCredentials(this.options.vertexJsonCredentials)
			: undefined
		const httpOptions = { timeout: this.timeoutMs }

		this.client = this.isVertex
			? parsedVertexCredentials
				? new GoogleGenAI({
						vertexai: true,
						project,
						location,
						httpOptions,
						googleAuthOptions: {
							credentials: parsedVertexCredentials,
						},
					})
				: this.options.vertexKeyFile
					? new GoogleGenAI({
							vertexai: true,
							project,
							location,
							httpOptions,
							googleAuthOptions: { keyFile: this.options.vertexKeyFile },
						})
					: new GoogleGenAI({ vertexai: true, project, location, httpOptions })
			: new GoogleGenAI({ apiKey, httpOptions })
	}

	async *createMessage(
		systemInstruction: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const { id: model, info } = this.getModel()
		const generationConfig = this.generationConfig()
		// Reset per-request metadata that we persist into apiConversationHistory.
		this.thoughtSignatures = []
		this.lastResponseId = undefined

		// Gemini 3 validates thought signatures for tool/function calling steps.
		// We must round-trip the signature when tools are in use, even if the user chose
		// a minimal thinking level (or thinkingConfig is otherwise absent).
		const includeThoughtSignatures = Boolean(generationConfig.thinkingConfig) || Boolean(metadata?.tools?.length)

		// The message list can include provider-specific meta entries such as
		// `{ type: "reasoning", ... }` that are intended only for providers like
		// openai-native. Gemini should never see those; they are not valid
		// Anthropic.MessageParam values and will cause failures (e.g. missing
		// `content` for the converter). Filter them out here.
		type ReasoningMetaLike = { type?: string }

		const geminiMessages = messages.filter((message): message is Anthropic.Messages.MessageParam => {
			const meta = message as ReasoningMetaLike
			if (meta.type === "reasoning") {
				return false
			}
			return true
		})

		// Build a map of tool IDs to names from previous messages
		// This is needed because Anthropic's tool_result blocks only contain the ID,
		// but Gemini requires the name in functionResponse
		const toolIdToName = new Map<string, string>()
		for (const message of messages) {
			if (Array.isArray(message.content)) {
				for (const block of message.content) {
					if (block.type === "tool_use") {
						toolIdToName.set(block.id, block.name)
					}
				}
			}
		}

		const contents = mergeConsecutiveGeminiContents(
			geminiMessages.flatMap((message) =>
				convertAnthropicMessageToGemini(message, {
					includeThoughtSignatures,
					toolIdToName,
					nativeToolCallIds: this.nativeToolCallIds,
				}),
			),
		)

		// Tools are always present (minimum ALWAYS_AVAILABLE_TOOLS).
		// Google built-in tools (Grounding, URL Context) are mutually exclusive
		// with function declarations in the Gemini API, so we always use
		// function declarations when tools are provided.
		// Our tool arrays hold function tools only (never OpenAI "custom" tools).
		const functionDeclarations = (metadata?.tools ?? []).map((tool) => {
			const { function: fn } = tool as OpenAI.Chat.ChatCompletionFunctionTool
			return {
				name: fn.name,
				description: fn.description,
				parametersJsonSchema: sanitizeSchemaForGemini(fn.parameters),
			}
		})
		const availableFunctionNameSet = new Set(functionDeclarations.map((declaration) => declaration.name))

		const tools: GenerateContentConfig["tools"] =
			functionDeclarations.length > 0
				? [
						{
							functionDeclarations,
						},
					]
				: []

		const config: GenerateContentConfig = {
			systemInstruction,
			...generationConfig,
			...(tools.length > 0 ? { tools } : {}),
		}

		// Do not pass metadata.allowedFunctionNames to Gemini. Live API testing showed
		// that allowedFunctionNames triggers a generic 400 INVALID_ARGUMENT at 26 or more
		// names. It can also
		// reject prior function calls if their names are absent from the current
		// allowed list. We still pass all declarations for history compatibility;
		// mode/tool restrictions are enforced by the tool execution layer.
		if (metadata?.tool_choice) {
			const choice = metadata.tool_choice
			let mode: FunctionCallingConfigMode
			let allowedFunctionNames: string[] | undefined

			if (choice === "auto") {
				mode = FunctionCallingConfigMode.AUTO
			} else if (choice === "none") {
				mode = FunctionCallingConfigMode.NONE
			} else if (choice === "required") {
				// "required" means the model must call at least one tool; Gemini uses ANY for this.
				mode = FunctionCallingConfigMode.ANY
			} else if (typeof choice === "object" && "function" in choice && choice.type === "function") {
				const selectedToolName = choice.function.name
				if (availableFunctionNameSet.has(selectedToolName)) {
					mode = FunctionCallingConfigMode.ANY
					allowedFunctionNames = [selectedToolName]
				} else {
					mode = FunctionCallingConfigMode.AUTO
				}
			} else {
				// Fall back to AUTO for unknown values to avoid unintentionally broadening tool access.
				mode = FunctionCallingConfigMode.AUTO
			}

			config.toolConfig = {
				functionCallingConfig: {
					mode,
					...(allowedFunctionNames ? { allowedFunctionNames } : {}),
				},
			}
		}

		// The task's signal: Stop closes the HTTP request.
		const params: GenerateContentParameters = {
			model,
			contents,
			config: { ...config, ...(metadata?.signal ? { abortSignal: metadata.signal } : {}) },
		}

		try {
			const result = await this.client.models.generateContentStream(params)

			let lastUsageMetadata: GenerateContentResponseUsageMetadata | undefined
			let pendingGroundingMetadata: GroundingMetadata | undefined
			let finalResponse: { responseId?: string } | undefined
			let lastFinishReason: string | undefined
			let emittedContent = false

			let toolCallCounter = 0

			for await (const chunk of result) {
				// Track the final structured response (per SDK pattern: candidate.finishReason)
				if (chunk.candidates && chunk.candidates[0]?.finishReason) {
					finalResponse = chunk as { responseId?: string }
					lastFinishReason = chunk.candidates[0].finishReason
				}
				// Process candidates and their parts to separate thoughts from content
				if (chunk.candidates && chunk.candidates.length > 0) {
					const candidate = chunk.candidates[0]

					if (candidate.groundingMetadata) {
						pendingGroundingMetadata = candidate.groundingMetadata
					}

					if (candidate.content && candidate.content.parts) {
						for (const part of candidate.content.parts as Array<{
							thought?: boolean
							text?: string
							thoughtSignature?: string
							functionCall?: { id?: string; name: string; args?: Record<string, unknown> }
						}>) {
							const nativeCallId = part.functionCall?.id
							if (nativeCallId) {
								this.nativeToolCallIds.add(nativeCallId)
							}
							const callId = part.functionCall
								? nativeCallId || `${part.functionCall.name}-${this.toolCallSequence++}`
								: undefined

							// Kept for API history with the part it came on: a function call's signature
							// goes back on that call only (Gemini 3 and later reject a call without it).
							if (includeThoughtSignatures && part.thoughtSignature) {
								this.thoughtSignatures.push({
									type: "thoughtSignature",
									thoughtSignature: part.thoughtSignature,
									...(callId ? { toolUseId: callId } : {}),
								})
							}

							if (part.thought) {
								// This is a thinking/reasoning part
								if (part.text) {
									yield { type: "reasoning", text: part.text }
								}
							} else if (part.functionCall) {
								// Gemini sends complete function calls in a single chunk
								// Emit as partial chunks for consistent handling with NativeToolCallParser
								const args = JSON.stringify(part.functionCall.args ?? {})
								emittedContent = true

								// Emit name first
								yield {
									type: "tool_call_partial",
									index: toolCallCounter,
									id: callId,
									name: part.functionCall.name,
									arguments: undefined,
								}

								// Then emit arguments
								yield {
									type: "tool_call_partial",
									index: toolCallCounter,
									id: callId,
									name: undefined,
									arguments: args,
								}

								toolCallCounter++
							} else {
								// This is regular content
								if (part.text) {
									emittedContent = true
									yield { type: "text", text: part.text }
								}
							}
						}
					}
				}

				// Fallback to the original text property if no candidates structure
				else if (chunk.text) {
					emittedContent = true
					yield { type: "text", text: chunk.text }
				}

				if (chunk.usageMetadata) {
					lastUsageMetadata = chunk.usageMetadata
				}
			}

			if (!emittedContent && lastFinishReason && ABNORMAL_GEMINI_FINISH_REASONS.has(lastFinishReason)) {
				throw new Error(`Stream finished without output (finishReason: ${lastFinishReason})`)
			}

			if (finalResponse?.responseId) {
				// Capture responseId so Task.addToApiConversationHistory can store it
				// alongside the assistant message in api_history.json.
				this.lastResponseId = finalResponse.responseId
			}

			if (lastFinishReason) {
				yield { type: "finish_reason", finishReason: lastFinishReason }
			}

			if (pendingGroundingMetadata) {
				const sources = this.extractGroundingSources(pendingGroundingMetadata)
				if (sources.length > 0) {
					yield { type: "grounding", sources }
				}
			}

			if (lastUsageMetadata) {
				const inputTokens = lastUsageMetadata.promptTokenCount ?? 0
				const outputTokens = lastUsageMetadata.candidatesTokenCount ?? 0
				const cacheReadTokens = lastUsageMetadata.cachedContentTokenCount
				const reasoningTokens = lastUsageMetadata.thoughtsTokenCount

				yield {
					type: "usage",
					inputTokens,
					outputTokens,
					cacheReadTokens,
					reasoningTokens,
					totalCost: this.calculateCost({
						info,
						inputTokens,
						outputTokens,
						cacheReadTokens,
						reasoningTokens,
					}),
				}
			}
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			const apiError = new ApiProviderError(errorMessage, this.providerName, model, "createMessage")
			TelemetryService.instance.captureException(apiError)

			throw handleProviderError(error, this.providerName, {
				messageTransformer: (msg) => t("common:errors.gemini.generate_stream", { error: msg }),
			})
		}
	}

	override getModel() {
		const { id, info } = selectGeminiModel(this.options)

		const params = getModelParams({
			format: "gemini",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: info.defaultTemperature ?? 1,
		})

		return { ...finishGeminiModel({ id, info }), ...params }
	}

	/** The profile's sampling and thinking settings, the same for the streaming and the one-shot request. */
	private generationConfig(): GenerateContentConfig {
		const { info, reasoning, maxTokens } = this.getModel()

		// The model's computed output limit; a stale modelMaxTokens from another model is ignored.
		const maxOutputTokens = maxTokens ?? undefined

		// Determine temperature respecting model capabilities and defaults:
		// - If supportsTemperature is explicitly false, ignore user overrides
		//   and pin to the model's defaultTemperature (or omit if undefined).
		// - Otherwise, allow the user setting to override, falling back to model default,
		//   then to 1 for Gemini provider default.
		const supportsTemperature = info.supportsTemperature !== false
		const temperature: number | undefined = supportsTemperature
			? (this.options.modelTemperature ?? info.defaultTemperature ?? 1)
			: info.defaultTemperature

		return {
			httpOptions:
				!this.isVertex && this.options.googleGeminiBaseUrl
					? { baseUrl: this.options.googleGeminiBaseUrl }
					: undefined,
			// The lowercase thinking level goes on the wire as before; the SDK's
			// enum type is the only difference (see GeminiReasoningParams).
			thinkingConfig: reasoning as GenerateContentConfig["thinkingConfig"],
			maxOutputTokens,
			temperature,
		}
	}

	private extractGroundingSources(groundingMetadata?: GroundingMetadata): GroundingSource[] {
		const chunks = groundingMetadata?.groundingChunks

		if (!chunks) {
			return []
		}

		return chunks
			.map((chunk): GroundingSource | null => {
				const uri = chunk.web?.uri
				const title = chunk.web?.title || uri || "Unknown Source"

				if (uri) {
					return {
						title,
						url: uri,
					}
				}
				return null
			})
			.filter((source): source is GroundingSource => source !== null)
	}

	private extractCitationsOnly(groundingMetadata?: GroundingMetadata): string | null {
		const sources = this.extractGroundingSources(groundingMetadata)

		if (sources.length === 0) {
			return null
		}

		const citationLinks = sources.map((source, i) => `[${i + 1}](${source.url})`)
		return citationLinks.join(", ")
	}

	async completePrompt(prompt: string): Promise<string> {
		return (await this.completePromptWithUsage(prompt)).text
	}

	async completePromptWithUsage(
		prompt: string,
		options?: { signal?: AbortSignal; reasoning?: "default" | "low" },
	): Promise<CompletionResult> {
		const { id: model, info } = this.getModel()

		try {
			const baseConfig = this.generationConfig()
			const lowLevel = options?.reasoning === "low" ? pickLowestGeminiThinkingLevel(info) : undefined
			const config: GenerateContentConfig = {
				...baseConfig,
				...(lowLevel
					? {
							thinkingConfig: {
								...(baseConfig.thinkingConfig ?? {}),
								thinkingLevel: lowLevel,
							} as unknown as GenerateContentConfig["thinkingConfig"],
						}
					: {}),
				...(options?.signal ? { abortSignal: options.signal } : {}),
			}

			const request = {
				model,
				contents: [{ role: "user", parts: [{ text: prompt }] }],
				config,
			}

			const result = await this.client.models.generateContent(request)

			// The SDK leaves thought parts out of `text`.
			let text = result.text ?? ""

			const candidate = result.candidates?.[0]
			if (candidate?.groundingMetadata) {
				const citations = this.extractCitationsOnly(candidate.groundingMetadata)
				if (citations) {
					text += `\n\n${t("common:errors.gemini.sources")} ${citations}`
				}
			}

			return { text, usage: geminiCompletionUsage(result.usageMetadata) }
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			const apiError = new ApiProviderError(errorMessage, this.providerName, model, "completePrompt")
			TelemetryService.instance.captureException(apiError)

			throw handleProviderError(error, this.providerName, {
				messageTransformer: (msg) => t("common:errors.gemini.generate_complete_prompt", { error: msg }),
			})
		}
	}

	public getThoughtSignatures(): ThoughtSignatureContentBlock[] {
		return this.thoughtSignatures
	}

	public getResponseId(): string | undefined {
		return this.lastResponseId
	}

	/**
	 * Gemini counts cached tokens inside the prompt (the OpenAI protocol), bills thinking tokens as
	 * output and prices by prompt size. Undefined when the selected prices lack input or output.
	 */
	public calculateCost({
		info,
		inputTokens,
		outputTokens,
		cacheReadTokens = 0,
		reasoningTokens = 0,
	}: {
		info: ModelInfo
		inputTokens: number
		outputTokens: number
		cacheReadTokens?: number
		reasoningTokens?: number
	}) {
		const prices = selectTierPrices(info, inputTokens, { promptSizeTiers: true })
		if (prices.inputPrice === undefined || prices.outputPrice === undefined) {
			return undefined
		}

		return calculateApiCost(
			"openai",
			info,
			{ inputTokens, outputTokens: outputTokens + reasoningTokens, cacheReadTokens },
			{ promptSizeTiers: true },
		).totalCost
	}
}

/**
 * What the Gemini and Vertex (Gemini) handlers report for a selected model:
 * Gemini models perform better with the edit tool instead of apply_diff, and
 * the API's model id has no `:thinking` suffix.
 */
export function finishGeminiModel({ id, info }: { id: string; info: ModelInfo }): { id: string; info: ModelInfo } {
	return {
		id: withoutThinkingSuffix(id),
		info: {
			...info,
			excludedTools: [...new Set([...(info.excludedTools || []), "apply_diff"])],
			includedTools: [...new Set([...(info.includedTools || []), "edit"])],
		},
	}
}

/** The `{ id, info }` that `GeminiHandler.getModel()` reports, without building a handler. */
export function resolveGeminiModel(options: ApiHandlerOptions): { id: string; info: ModelInfo } {
	return finishGeminiModel(selectGeminiModel(options))
}
