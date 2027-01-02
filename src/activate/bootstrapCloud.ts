import * as vscode from "vscode"

import { type AuthState, type CloudUserInfo } from "@tumble-code/types"
import { CloudService } from "@tumble-code/cloud"
import { TelemetryService } from "@tumble-code/telemetry"

import { CloudSecretValues, type McpServerSecretFields } from "../core/config/CloudSecretValues"
import type { ContextProxy } from "../core/config/ContextProxy"
import type { ClineProvider } from "../core/webview/ClineProvider"
import { startCloudInBackground } from "../extension/cloudStartup"
import { logger } from "../utils/logging"

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
	if (!isPlainRecord(value)) {
		return undefined
	}
	const out: Record<string, string> = {}
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string") {
			out[key] = entry
		}
	}
	return Object.keys(out).length > 0 ? out : undefined
}

function readMcpServerSecrets(provider: ClineProvider): McpServerSecretFields[] {
	const servers = provider.getMcpHub()?.getAllServers() ?? []
	return servers.map((server) => {
		if (typeof server.config !== "string") {
			return {}
		}
		try {
			const parsed = JSON.parse(server.config) as unknown
			if (!isPlainRecord(parsed)) {
				return {}
			}
			const env = toStringRecord(parsed.env)
			const headers = toStringRecord(parsed.headers)
			return {
				...(env ? { env } : {}),
				...(headers ? { headers } : {}),
			}
		} catch {
			return {}
		}
	})
}

export interface CloudBootstrapHandle {
	cloudStart: Promise<void>
	cleanupHandlers: () => void
}

/**
 * Wires CloudSecretValues redaction (including MCP env/header secrets parsed
 * from `server.config`), initializes CloudService in the background so slow
 * keyring reads never delay command registration, and returns a cleanup hook
 * for `deactivate()`.
 */
export function bootstrapCloud(params: {
	context: vscode.ExtensionContext
	contextProxy: ContextProxy
	provider: ClineProvider
	postStateListener: () => Promise<void>
}): CloudBootstrapHandle {
	const { context, contextProxy, provider, postStateListener } = params

	// The cloud package logs through this function.
	const cloudLogger = (...args: unknown[]) => logger.info(...args)

	// Every payload for the cloud is redacted with these values (provider keys of all profiles
	// plus secret-like env/header values from configured MCP servers).
	const cloudSecretValues = new CloudSecretValues(contextProxy, provider.providerSettingsManager, () =>
		readMcpServerSecrets(provider),
	)
	context.subscriptions.push(
		cloudSecretValues,
		context.secrets.onDidChange(() => void cloudSecretValues.refresh()),
		provider.onDidChangeMcpServers(() => void cloudSecretValues.refresh()),
	)

	let cloudService: CloudService | undefined

	const authStateChangedHandler = async (_data: { state: AuthState; previousState: AuthState }) => {
		await postStateListener()
	}

	const settingsUpdatedHandler = async () => {
		await postStateListener()
	}

	const userInfoHandler = async (_data: { userInfo: CloudUserInfo }) => {
		await postStateListener()
	}

	// Start the cloud service in the background (P9). Activation used to await
	// it here, before the webview and the commands were registered, so a slow
	// start (the OS keyring read in the auth service) delayed every command.
	// A broken cloud backend (bad URL, corrupted credentials, Authentik down)
	// must NEVER take down the whole extension either: every failure below is
	// logged and activation continues in local-only mode.
	const cloudStart = startCloudInBackground(
		async () => {
			try {
				await cloudSecretValues.refresh()
				cloudService = await CloudService.createInstance(context, cloudSecretValues.get, cloudLogger, {
					"auth-state-changed": authStateChangedHandler,
					"settings-updated": settingsUpdatedHandler,
					"user-info": userInfoHandler,
				})

				// Telemetry registration fails softly - a broken telemetry client must
				// not disable the rest of the cloud layer (pre-existing semantics).
				try {
					if (cloudService.telemetryClient) {
						TelemetryService.instance.register(cloudService.telemetryClient)
					}
				} catch (error) {
					logger.error(
						`[CloudService] Failed to register TelemetryClient: ${error instanceof Error ? error.message : String(error)}`,
					)
				}

				// Add to subscriptions for proper cleanup on deactivate.
				context.subscriptions.push(cloudService)
			} catch (error) {
				cloudService = undefined
				logger.error(
					`[CloudService] initialization failed - continuing in local-only mode: ${error instanceof Error ? error.message : String(error)}`,
				)
			}

			// Trigger initial cloud profile sync now that CloudService is ready.
			// Safe to call even when cloudService is undefined - the provider internally
			// guards with CloudService.hasInstance().
			try {
				await provider.initializeCloudProfileSyncWhenReady()
			} catch (error) {
				logger.error(
					`[CloudService] Failed to initialize cloud profile sync: ${error instanceof Error ? error.message : String(error)}`,
				)
			}

			// The sidebar may have been shown while the cloud was starting, with
			// signed-out cloud facts: push the real ones.
			await postStateListener()
		},
		(message) => logger.info(message),
	)

	const cleanupHandlers = () => {
		if (cloudService && CloudService.hasInstance()) {
			try {
				CloudService.instance.off("auth-state-changed", authStateChangedHandler)
				CloudService.instance.off("settings-updated", settingsUpdatedHandler)
				CloudService.instance.off("user-info", userInfoHandler)
				logger.info("CloudService event handlers cleaned up")
			} catch (error) {
				logger.error(
					`Failed to clean up CloudService event handlers: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}
	}

	return { cloudStart, cleanupHandlers }
}
