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

/** Provider profile and model list replies. */
export type ProviderProfilesExtensionMessageType = "listApiConfig" | "providerModels" | "cliSessionStarted"

export interface LanguageModelChatSelector {
	vendor?: string
	family?: string
	version?: string
	id?: string
}
