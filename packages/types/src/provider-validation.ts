import type { providerCredentialFields } from "./provider-config/index.js"
import { providerModelDefinitions } from "./provider-models.js"
import type { ProviderName, ProviderSettings } from "./provider-settings.js"
import { QWEN_CODE_CHINA_BASE_URL, QWEN_CODE_INTERNATIONAL_BASE_URL } from "./providers/qwen-code.js"

/**
 * The settings field that holds a provider's API key, or null when the
 * provider has no single API key: it signs in with OAuth (openai-codex),
 * runs locally without one (lmstudio), borrows the
 * editor's models (vscode-lm), is the test provider (fake-ai), or resolves a
 * credential set from its cloud SDK (bedrock: AWS access keys, profile or API
 * key; vertex: a service-account file or JSON).
 *
 * The field must be one of the provider's credentials in
 * `providerCredentialFields` (checked by the type below), so it is stored in the
 * secret store.
 *
 * A field listed here is not necessarily required: `providerRequiresApiKey`
 * says whether a profile is valid without it (Ollama takes an optional key for
 * a remote server).
 */
export const providerApiKeyFields = {
	openrouter: "openRouterApiKey",
	litellm: "litellmApiKey",
	deepseek: "deepSeekApiKey",
	ollama: "ollamaApiKey",
	lmstudio: null,
	"vscode-lm": null,
	openai: "openAiApiKey",
	"fake-ai": null,
	anthropic: "apiKey",
	bedrock: null,
	gemini: "geminiApiKey",
	mistral: "mistralApiKey",
	moonshot: "moonshotApiKey",
	minimax: "minimaxApiKey",
	"openai-codex": null,
	"openai-native": "openAiNativeApiKey",
	"qwen-code": "qwenCodeApiKey",
	vertex: null,
	xai: "xaiApiKey",
	zai: "zaiApiKey",
} as const satisfies { [provider in ProviderName]: (typeof providerCredentialFields)[provider][number] | null }

export type ProviderValidationMessage =
	| "settings:validation.apiKey"
	| "settings:validation.awsRegion"
	| "settings:validation.googleCloud"
	| "settings:validation.openAi"
	| "settings:validation.modelId"
	| "settings:validation.modelSelector"

/**
 * What a provider profile must fill in before it can be used: nothing, or a
 * list of settings fields that must all be set, with the (i18n key of the)
 * message shown when one is missing.
 */
export type ProviderValidationStrategy =
	| { readonly kind: "none" }
	| {
			readonly kind: "required-fields"
			readonly fields: readonly (keyof ProviderSettings)[]
			readonly message: ProviderValidationMessage
	  }

const noValidation = { kind: "none" } as const
const apiKeyValidation = (provider: keyof typeof providerApiKeyFields) =>
	({
		kind: "required-fields",
		fields: [providerApiKeyFields[provider] as keyof ProviderSettings],
		message: "settings:validation.apiKey",
	}) as const

/**
 * The fields each provider requires. The settings UI refuses to save a
 * profile that misses one, and the CLI refuses to start a run without them
 * (API key and model id; it resolves the other fields its own way).
 */
export const providerValidationRegistry = {
	openrouter: apiKeyValidation("openrouter"),
	litellm: apiKeyValidation("litellm"),
	deepseek: apiKeyValidation("deepseek"),
	ollama: { kind: "required-fields", fields: ["ollamaModelId"], message: "settings:validation.modelId" },
	lmstudio: { kind: "required-fields", fields: ["lmStudioModelId"], message: "settings:validation.modelId" },
	"vscode-lm": {
		kind: "required-fields",
		fields: ["vsCodeLmModelSelector"],
		message: "settings:validation.modelSelector",
	},
	openai: {
		kind: "required-fields",
		fields: ["openAiBaseUrl", "openAiModelId"],
		message: "settings:validation.openAi",
	},
	"fake-ai": noValidation,
	anthropic: apiKeyValidation("anthropic"),
	bedrock: { kind: "required-fields", fields: ["awsRegion"], message: "settings:validation.awsRegion" },
	gemini: apiKeyValidation("gemini"),
	mistral: apiKeyValidation("mistral"),
	moonshot: apiKeyValidation("moonshot"),
	minimax: apiKeyValidation("minimax"),
	"openai-codex": noValidation,
	"openai-native": apiKeyValidation("openai-native"),
	"qwen-code": apiKeyValidation("qwen-code"),
	vertex: {
		kind: "required-fields",
		fields: ["vertexProjectId", "vertexRegion"],
		message: "settings:validation.googleCloud",
	},
	xai: apiKeyValidation("xai"),
	zai: apiKeyValidation("zai"),
} as const satisfies { [provider in ProviderName]: ProviderValidationStrategy }

/**
 * The environment variable the CLI reads a provider's API key from when the
 * profile it runs has none, for a server or CI that keeps keys out of files.
 * Providers without a single API key have none, and so has `openai`: its base
 * URL can point at any server, so each of its profiles carries its own key.
 */
const providerApiKeyEnvVars: Partial<Record<ProviderName, string>> = {
	anthropic: "ANTHROPIC_API_KEY",
	deepseek: "DEEPSEEK_API_KEY",
	gemini: "GOOGLE_API_KEY",
	litellm: "LITELLM_API_KEY",
	minimax: "MINIMAX_API_KEY",
	mistral: "MISTRAL_API_KEY",
	moonshot: "MOONSHOT_API_KEY",
	ollama: "OLLAMA_API_KEY",
	"openai-native": "OPENAI_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
	// The name the Qwen Code CLI reserves for a Token Plan key.
	"qwen-code": "BAILIAN_TOKEN_PLAN_API_KEY",
	xai: "XAI_API_KEY",
	zai: "ZAI_API_KEY",
}

/**
 * The settings field that sends a provider's requests, and so its API key, to
 * a server the profile names instead of the provider's own. The CLI's
 * `--base-url` flag writes it.
 */
export const providerBaseUrlFields: Partial<Record<ProviderName, keyof ProviderSettings>> = {
	anthropic: "anthropicBaseUrl",
	"openai-native": "openAiNativeBaseUrl",
	gemini: "googleGeminiBaseUrl",
	openrouter: "openRouterBaseUrl",
	litellm: "litellmBaseUrl",
	deepseek: "deepSeekBaseUrl",
	ollama: "ollamaBaseUrl",
	lmstudio: "lmStudioBaseUrl",
	openai: "openAiBaseUrl",
	bedrock: "awsBedrockEndpoint",
	mistral: "mistralCodestralUrl",
	moonshot: "moonshotBaseUrl",
	minimax: "minimaxBaseUrl",
	"qwen-code": "qwenCodeBaseUrl",
}

/** True when a key issued for `a`'s server may serve `b`: same provider and same base URL. */
export function sameKeyDestination(a: ProviderSettings, b: ProviderSettings): boolean {
	const field = a.apiProvider ? providerBaseUrlFields[a.apiProvider as ProviderName] : undefined
	return a.apiProvider === b.apiProvider && (!field || (a[field] || undefined) === (b[field] || undefined))
}

const OFFICIAL_REGIONAL_BASE_URLS: Partial<Record<ProviderName, readonly string[]>> = {
	moonshot: ["https://api.moonshot.ai/v1", "https://api.moonshot.cn/v1"],
	minimax: ["https://api.minimax.io/v1", "https://api.minimaxi.com/v1"],
	"qwen-code": [QWEN_CODE_INTERNATIONAL_BASE_URL, QWEN_CODE_CHINA_BASE_URL],
}

const LOOPBACK_BASE_URL_PROVIDERS = new Set<ProviderName>(["litellm", "ollama"])

function isLoopbackUrl(raw: string): boolean {
	try {
		const parsed = new URL(raw)
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return false
		}
		const host = parsed.hostname.toLowerCase()
		return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"
	} catch {
		return false
	}
}

/**
 * The environment variable `settings` may take its API key from: none when
 * the profile names its own custom remote server override, which the
 * variable's key was not issued for. Official regional endpoints
 * (`moonshot`, `minimax`, `qwen-code`) and loopback URLs for `litellm`/`ollama`
 * still resolve their environment variable.
 */
export function apiKeyEnvVarFor(settings: ProviderSettings): string | undefined {
	const provider = settings.apiProvider as ProviderName | undefined
	if (!provider) {
		return undefined
	}
	const envVar = providerApiKeyEnvVars[provider]
	if (!envVar) {
		return undefined
	}
	const baseUrlField = providerBaseUrlFields[provider]
	const baseUrl = baseUrlField ? settings[baseUrlField] : undefined
	if (typeof baseUrl === "string" && baseUrl.trim().length > 0) {
		const trimmed = baseUrl.trim()
		if (LOOPBACK_BASE_URL_PROVIDERS.has(provider)) {
			return isLoopbackUrl(trimmed) ? envVar : undefined
		}
		const officialUrls = OFFICIAL_REGIONAL_BASE_URLS[provider]
		let end = trimmed.length
		while (end > 0 && trimmed[end - 1] === "/") {
			end--
		}
		const normalized = trimmed.slice(0, end)
		if (!officialUrls?.includes(normalized)) {
			return undefined
		}
	}
	return envVar
}

/** `settings` with its empty API key field filled from its environment variable (`apiKeyEnvVarFor`), when that is set. */
export function withApiKeyFromEnv(
	settings: ProviderSettings,
	env: Readonly<Record<string, string | undefined>>,
): ProviderSettings {
	const provider = settings.apiProvider as ProviderName | undefined
	const field = provider ? providerApiKeyFields[provider] : undefined
	const variable = apiKeyEnvVarFor(settings)
	const value = variable ? env[variable] : undefined
	return field && value && !settings[field] ? { ...settings, [field]: value } : settings
}

const requiredFields = (provider: ProviderName): readonly string[] => {
	const strategy: ProviderValidationStrategy = providerValidationRegistry[provider]
	return strategy.kind === "required-fields" ? strategy.fields : []
}

/** The settings field that holds the provider's API key (null when it has none). */
export function getProviderApiKeyField(provider: ProviderName): keyof ProviderSettings | null {
	return providerApiKeyFields[provider]
}

/** True when a profile of this provider is not valid without its API key. */
export function providerRequiresApiKey(provider: ProviderName): boolean {
	const field = getProviderApiKeyField(provider)
	return field !== null && requiredFields(provider).includes(field)
}

/**
 * True when the user has to name the model: the provider has no default
 * model (its model list is whatever the user's server offers).
 */
export function providerRequiresModelId(provider: ProviderName): boolean {
	const field = providerModelDefinitions[provider].modelIdField
	return field !== null && requiredFields(provider).includes(field)
}
