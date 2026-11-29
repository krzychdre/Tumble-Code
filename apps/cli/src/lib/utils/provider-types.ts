/**
 * Provider tables for the CLI.
 *
 * All provider IDs come from the shared @tumble-code/types registry; the CLI never
 * hand-maintains its own provider allowlist. From the shared tables come:
 *  - the API-key settings field (`providerApiKeyFields`),
 *  - whether a run needs the key (`providerRequiresApiKey`, the rule the
 *    settings UI validates profiles with),
 *  - the model-id settings field (`providerModelDefinitions`).
 *
 * Only CLI data is written here: the base-url field the `--base-url` flag
 * writes.
 *
 * Persisted aliases:
 *  - "tumble": the cloud provider id shipped by BR-09 (rebrand). The CLI has
 *    no cloud handler, so it maps to the openrouter provider settings.
 */

import {
	activeProviderIds,
	getProviderApiKeyField,
	providerModelDefinitions,
	providerRequiresApiKey as sharedProviderRequiresApiKey,
	providerRequiresModelId as sharedProviderRequiresModelId,
} from "@tumble-code/types"

/**
 * The providers excluded from the CLI, with the reason for each exclusion.
 *
 * - "vscode-lm": requires the real VS Code LM API (vscode.lm.selectChatModels).
 *   The CLI's @tumble-code/vscode-shim mock exports no `lm` property, so the
 *   handler would throw at runtime.
 * - "fake-ai": hidden internal test provider, not an inference provider.
 */
export const excludedProviderIds = ["vscode-lm", "fake-ai"] as const satisfies readonly string[]

export type ExcludedProviderId = (typeof excludedProviderIds)[number]

/**
 * Provider ids accepted from the `--provider` flag (and the old
 * cli-settings.json) that do not exist in the shared registry. Each maps to the
 * real provider whose settings are used at runtime.
 */
export const providerIdAliases: Record<string, SupportedProvider> = {
	tumble: "openrouter",
}

/**
 * Resolve a user-facing provider id to the supported provider used for
 * settings/env/key resolution. Unknown ids pass through unchanged so the caller
 * can reject them with the normal "invalid provider" message.
 */
export function resolveProviderIdAlias(provider: string): string {
	return providerIdAliases[provider] ?? provider
}

/** True when the id is a supported provider OR a known persisted alias. */
export function isAcceptedProvider(provider: string): boolean {
	return isSupportedProvider(provider) || provider in providerIdAliases
}

/**
 * The CLI-supported provider list, derived from the shared registry:
 * every active (and hidden) provider id minus the excluded ids above.
 */
export const supportedProviders = activeProviderIds.filter(
	(id): id is Exclude<(typeof activeProviderIds)[number], ExcludedProviderId> =>
		!(excludedProviderIds as readonly string[]).includes(id),
)

export type SupportedProvider = (typeof supportedProviders)[number]

export function isSupportedProvider(provider: string): provider is SupportedProvider {
	return (supportedProviders as readonly string[]).includes(provider)
}

/**
 * The settings field the `--base-url` flag writes, where the provider's
 * schema has one.
 */
const providerBaseUrlFields: Partial<Record<SupportedProvider, string>> = {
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
	// None for mistral: the schema's mistralCodestralUrl is read only for
	// codestral-* models (src/api/providers/mistral.ts), so a base URL mapped
	// there was silently ignored for every other Mistral model.
	moonshot: "moonshotBaseUrl",
	minimax: "minimaxBaseUrl",
	"qwen-code": "qwenCodeBaseUrl",
}

/**
 * True when a run needs the provider's API key: the rule the settings UI
 * validates profiles with (`providerValidationRegistry` in @tumble-code/types).
 */
export function providerRequiresApiKey(provider: SupportedProvider): boolean {
	return sharedProviderRequiresApiKey(provider)
}

/** True when the provider has no default model, so a run must name one. */
export function providerRequiresModelId(provider: SupportedProvider): boolean {
	return sharedProviderRequiresModelId(provider)
}

/** The extension settings field for the provider's API key (null when it has none). */
export function getApiKeyField(provider: SupportedProvider): string | null {
	return getProviderApiKeyField(provider)
}

/** The extension settings field for the provider's base URL (undefined if none). */
export function getBaseUrlField(provider: SupportedProvider): string | undefined {
	return providerBaseUrlFields[provider]
}

/** The extension settings field for the provider's model id (the one its handler reads). */
export function getModelField(provider: SupportedProvider): string {
	return providerModelDefinitions[provider].modelIdField
}

/**
 * The provider settings of a connection given as provider, key, model and
 * base URL (the old cli-settings.json). Each is written only when present;
 * the model field follows the provider's own field (routers use
 * provider-specific model id fields).
 *
 * Throws when a `baseUrl` is given for a provider whose settings schema has
 * no base-url field (decision 5 of ai_plans/2026-08-04_cli-provider-parity.md),
 * instead of silently dropping it.
 */
export function getProviderSettings(
	provider: SupportedProvider,
	apiKey: string | undefined,
	model: string | undefined,
	baseUrl: string | undefined,
): Record<string, unknown> & { apiProvider: SupportedProvider } {
	const config: Record<string, unknown> & { apiProvider: SupportedProvider } = { apiProvider: provider }

	const modelField = getModelField(provider)
	if (model) config[modelField] = model

	if (baseUrl) {
		const baseUrlField = getBaseUrlField(provider)
		if (!baseUrlField) {
			throw new Error(`Provider '${provider}' does not support a base URL`)
		}
		config[baseUrlField] = baseUrl
	}

	if (apiKey) {
		// bedrock maps the key to the token credentials fields.
		if (provider === "bedrock") {
			config.awsUseApiKey = true
			config.awsApiKey = apiKey
		} else {
			const apiKeyField = getApiKeyField(provider)
			if (apiKeyField) {
				config[apiKeyField] = apiKey
			}
		}
	}

	return config
}
