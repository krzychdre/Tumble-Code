/*
 * Extension host channel, cloudAuth domain: the webview requests handled by
 * src/core/webview/messageHandlers/cloudAuth.ts and the host to view
 * messages of the same domain.
 */

/** Cloud account, sharing, organization and OpenAI Codex sign-in. */
export type CloudAuthWebviewMessageType =
	| "shareCurrentTask"
	| "taskSyncEnabled"
	| "rooCloudSignIn"
	| "rooCloudSignOut"
	| "openAiCodexSignIn"
	| "openAiCodexSignOut"
	| "rooCloudManualUrl"
	| "switchOrganization"
	| "requestOpenAiCodexModels"
	| "requestCloudTasks"
	| "deleteCloudTask"
	| "unshareCloudTask"
	| "openCloudTask"
	| "copyCloudShareUrl"
	| "handoffCloudTask"

/**
 * Cloud account, sharing, organization and OpenAI Codex replies.
 *
 * `cloudAuthResult` answers `rooCloudSignIn` (only when it fails),
 * `rooCloudManualUrl` and `rooCloudSignOut`: `text` names the request,
 * `success` and `error` say how it went. The CLI shows it, because the CLI
 * mutes the extension's notifications.
 */
export type CloudAuthExtensionMessageType =
	| "shareTaskSuccess"
	| "organizationSwitchResult"
	| "openAiCodexModels"
	| "cloudAuthResult"
	| "cloudTasks"
	| "cloudTaskActionResult"

/** The models the signed-in ChatGPT account may use (`GET /v1/models`), or why they are unknown. */
export interface OpenAiCodexModelsMessage {
	type: "openAiCodexModels"
	values?: { modelIds: string[] }
	error?: string
}

export interface RequestOpenAiCodexModelsMessage {
	type: "requestOpenAiCodexModels"
}
