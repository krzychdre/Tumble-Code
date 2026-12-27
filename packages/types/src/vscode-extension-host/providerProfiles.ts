/*
 * Extension host channel, providerProfiles domain: the webview requests handled by
 * src/core/webview/messageHandlers/providerProfiles.ts and the host to view
 * messages of the same domain.
 */

/** Provider profiles and model lists. */
export type ProviderProfilesWebviewMessageType =
	| "requestProviderModels"
	| "lockApiConfigAcrossModes"
	| "lockModeApiConfig"
	| "cliSessionStart"
	| "cliSwitchProfile"
	| "assignCurrentApiConfigToModes"
	| "toggleApiConfigPin"
	| "enhancementApiConfigId"
	| "upsertApiConfiguration"
	| "renameApiConfiguration"
	| "loadApiConfiguration"
	| "loadApiConfigurationById"
	| "deleteApiConfiguration"
	| "startOpenRouterSignIn"
	| "probeOpenAiCompatibleServer"

/** Provider profile and model list replies. */
export type ProviderProfilesExtensionMessageType =
	"listApiConfig" | "providerModels" | "cliSessionStarted" | "openAiCompatibleServerProbeResult"

export interface OpenAiCompatibleServerProbeRequest {
	requestId: string
	baseUrl: string
	apiKey?: string
	modelId?: string
	headers?: Record<string, string>
}

export type OpenAiCompatibleServerProbeResult =
	| {
			ok: true
			contextWindow?: number
			maxTokens?: number
			supportsImages?: boolean
			serverKind?: "llama.cpp" | "vllm" | "lmstudio" | "openai-compatible"
			detectedModelId?: string
	  }
	| {
			ok: false
			error: string
	  }

export interface LanguageModelChatSelector {
	vendor?: string
	family?: string
	version?: string
	id?: string
}
