import {
	type ModelInfo,
	type ProviderSettings,
	type ModelSourceId,
	ANTHROPIC_DEFAULT_MAX_TOKENS,
	isCompactProfile,
} from "@tumble-code/types"

// ApiHandlerOptions
// Extend ProviderSettings (minus apiProvider) with handler-specific toggles.
export type ApiHandlerOptions = Omit<ProviderSettings, "apiProvider"> & {
	/**
	 * When true and using OpenAI Responses API models that support reasoning summaries,
	 * include reasoning.summary: "auto" so the API returns summaries (we already parse
	 * and surface them). Defaults to true; set to false to disable summaries.
	 */
	enableResponsesReasoningSummary?: boolean
	/**
	 * Optional override for Ollama's num_ctx parameter.
	 * When set, this value will be used in Ollama chat requests.
	 * When undefined, Ollama will use the model's default num_ctx from the Modelfile.
	 */
	ollamaNumCtx?: number
}

export type FetchableModelSourceId = Extract<
	ModelSourceId,
	"openrouter" | "litellm" | "ollama" | "lmstudio" | "deepseek"
>

// Reasoning

export const shouldUseReasoningBudget = ({
	model,
	settings,
}: {
	model: ModelInfo
	settings?: ProviderSettings
}): boolean => !!model.requiredReasoningBudget || (!!model.supportsReasoningBudget && !!settings?.enableReasoningEffort)

export const shouldUseReasoningEffort = ({
	model,
	settings,
}: {
	model: ModelInfo
	settings?: ProviderSettings
}): boolean => {
	// Explicit off switch
	if (settings?.enableReasoningEffort === false) return false

	// Selected effort from settings or model default
	const selectedEffort = (settings?.reasoningEffort ?? model.reasoningEffort) as
		"disable" | "none" | "minimal" | "low" | "medium" | "high" | undefined

	// "disable" explicitly omits reasoning
	if (selectedEffort === "disable") return false

	const cap = model.supportsReasoningEffort as unknown

	// Capability array: use only if selected is included (treat "none"/"minimal" as valid)
	if (Array.isArray(cap)) {
		return !!selectedEffort && (cap as ReadonlyArray<string>).includes(selectedEffort as string)
	}

	// Boolean capability: true → require a selected effort
	if (model.supportsReasoningEffort === true) {
		return !!selectedEffort
	}

	// Not explicitly supported: only allow when the model itself defines a default effort
	// Ignore settings-only selections when capability is absent/false
	const modelDefaultEffort = model.reasoningEffort as "none" | "minimal" | "low" | "medium" | "high" | undefined
	return !!modelDefaultEffort
}

export const DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS = 16_384
export const DEFAULT_HYBRID_REASONING_MODEL_THINKING_TOKENS = 8_192
export const GEMINI_25_PRO_MIN_THINKING_TOKENS = 128

// Max Tokens

/** Most output tokens the compact profile reserves when the model states no positive maxTokens. */
export const COMPACT_MAX_OUTPUT_TOKENS = 4096
/** Share of the context window the compact reservation may take at most (small windows). */
export const COMPACT_OUTPUT_WINDOW_SHARE = 0.15

/**
 * Output space the compact profile reserves for a model without a positive `maxTokens`:
 * `min(4096, floor(contextWindow * 0.15))`, 4096 for a 40,960-token window. A local model
 * profile often leaves `maxTokens` at -1 ("no limit"), which used to reserve nothing, so a long
 * answer could run past the window. 4096 tokens fit a full tool call or a condense summary; the
 * 15 percent share keeps a very small window usable.
 */
export function getCompactOutputReservation(contextWindow: number): number {
	return contextWindow > 0
		? Math.min(COMPACT_MAX_OUTPUT_TOKENS, Math.floor(contextWindow * COMPACT_OUTPUT_WINDOW_SHARE))
		: COMPACT_MAX_OUTPUT_TOKENS
}

/** Share of the context window the catalog's default output limit may take at most. */
const CATALOG_DEFAULT_OUTPUT_WINDOW_SHARE = 0.1

/**
 * The catalog's `defaultMaxTokens` (Claude) within the model's `maxTokens` and 10 percent of its
 * context window, or undefined without one. The same value is sent and reserved, so a small window
 * keeps room for the conversation.
 */
export function getCatalogDefaultMaxTokens(model: ModelInfo): number | undefined {
	if (!model.defaultMaxTokens) {
		return undefined
	}
	return Math.min(
		model.defaultMaxTokens,
		model.maxTokens || Infinity,
		Math.floor(model.contextWindow * CATALOG_DEFAULT_OUTPUT_WINDOW_SHARE),
	)
}

/**
 * The user's `modelMaxTokens` within the model's `maxTokens`, or undefined without a positive
 * value. A value carried over from another model (a 131072 slider on Grok) would otherwise reach
 * a model with a lower ceiling and get a 400.
 */
function userMaxTokens(model: ModelInfo, settings: ProviderSettings | undefined): number | undefined {
	const value = settings?.modelMaxTokens
	if (!value || value <= 0) {
		return undefined
	}
	return model.maxTokens ? Math.min(value, model.maxTokens) : value
}

export const getModelMaxOutputTokens = ({
	modelId,
	model,
	settings,
	format,
}: {
	modelId: string
	model: ModelInfo
	settings?: ProviderSettings
	format?: "anthropic" | "openai" | "gemini" | "openrouter"
}): number | undefined => {
	const catalogDefault = getCatalogDefaultMaxTokens(model)

	if (shouldUseReasoningBudget({ model, settings })) {
		return userMaxTokens(model, settings) || catalogDefault || DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS
	}

	if (catalogDefault) {
		return catalogDefault
	}

	// Compact profile (small local models): a missing or non-positive maxTokens reserves a
	// bounded output instead of nothing (-1 used to win every min below) or the 8192 fallback.
	// A positive maxTokens, and an explicit modelMaxTokens on a model with a max-output
	// slider, keep the rules below.
	if (
		isCompactProfile(settings) &&
		!(typeof model.maxTokens === "number" && model.maxTokens > 0) &&
		!(model.supportsMaxTokens && settings?.modelMaxTokens != null && settings.modelMaxTokens > 0)
	) {
		return getCompactOutputReservation(model.contextWindow)
	}

	const isAnthropicContext =
		modelId.includes("claude") ||
		format === "anthropic" ||
		(format === "openrouter" && modelId.startsWith("anthropic/"))

	// For "Hybrid" reasoning models, discard the model's actual maxTokens for Anthropic contexts
	if (model.supportsReasoningBudget && isAnthropicContext) {
		return ANTHROPIC_DEFAULT_MAX_TOKENS
	}

	// For Anthropic contexts, always ensure a maxTokens value is set
	if (isAnthropicContext && (!model.maxTokens || model.maxTokens === 0)) {
		return ANTHROPIC_DEFAULT_MAX_TOKENS
	}

	// Models that expose a configurable max-output slider (e.g. Z.ai GLM) honor the user's
	// explicit override instead of the default 20% context-window clamp, capped at the model's
	// own ceiling. This keeps the runtime budget consistent with the value sent to the provider.
	const userMax = userMaxTokens(model, settings)
	if (model.supportsMaxTokens && userMax) {
		return userMax
	}

	// If model has explicit maxTokens, clamp it to 20% of the context window
	// Exception: GPT-5 models should use their exact configured max output tokens
	if (model.maxTokens) {
		// Check if this is a GPT-5 model (case-insensitive)
		const isGpt5Model = modelId.toLowerCase().includes("gpt-5")

		// GPT-5 models bypass the 20% cap and use their full configured max tokens
		if (isGpt5Model) {
			return model.maxTokens
		}

		// All other models are clamped to 20% of context window
		return Math.min(model.maxTokens, Math.ceil(model.contextWindow * 0.2))
	}

	// For non-Anthropic formats without explicit maxTokens, return undefined
	if (format) {
		return undefined
	}

	// Default fallback
	return ANTHROPIC_DEFAULT_MAX_TOKENS
}

// GetModelsOptions

// Allow callers to always pass apiKey/baseUrl without excess property errors,
// while still enforcing required fields per provider where applicable.
type CommonFetchParams = {
	apiKey?: string
	baseUrl?: string
}

// Exhaustive, value-level map for all dynamic providers.
// If a new dynamic provider is added in packages/types, this will fail to compile
// until a corresponding entry is added here.
const _dynamicProviderExtras = {
	openrouter: {} as {}, // eslint-disable-line @typescript-eslint/no-empty-object-type
	litellm: {} as { apiKey: string; baseUrl: string },
	ollama: {} as {}, // eslint-disable-line @typescript-eslint/no-empty-object-type
	lmstudio: {} as {}, // eslint-disable-line @typescript-eslint/no-empty-object-type
	deepseek: {} as { apiKey?: string; baseUrl?: string },
} as const satisfies Record<FetchableModelSourceId, object>

// Build the dynamic options union from the map, intersected with CommonFetchParams
// so extra fields are always allowed while required ones are enforced.
export type GetModelsOptions = {
	[P in keyof typeof _dynamicProviderExtras]: ({ provider: P } & (typeof _dynamicProviderExtras)[P]) &
		CommonFetchParams
}[FetchableModelSourceId]
