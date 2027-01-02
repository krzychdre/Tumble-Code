// Provider (API configuration) profiles and model lists.

import * as vscode from "vscode"
import { fetchModelSource } from "../../../api/providers/fetchers/modelSourceRegistry"
import { probeOpenAiCompatibleServer } from "../../../api/providers/openai-compat/serverProbe"
import { t } from "../../../i18n"
import { logAndToast, serializeError, type HandlerContext } from "./context"
import type { DomainHandlerMap } from "./types"
import { logger } from "../../../utils/logging"

/** Runs `action` and answers the CLI, which waits for the reply before it sends its next task. */
async function replyToCli({ provider }: HandlerContext, label: string, action: () => Promise<unknown>) {
	let error: string | undefined
	try {
		await action()
	} catch (caught) {
		error = caught instanceof Error ? caught.message : String(caught)
		logger.error(`[${label}] ${error}`)
	}
	await provider.postMessageToWebview({ type: "cliSessionStarted", text: error })
}

export const providerProfilesHandlers: DomainHandlerMap<"providerProfiles"> = {
	requestProviderModels: async (ctx, message) => {
		const { provider } = ctx
		const request = message.modelSourceRequest
		if (!request) {
			return
		}

		try {
			const { apiConfiguration } = await provider.getState()
			const payload = await fetchModelSource(request, {
				apiConfiguration,
			})
			await provider.postMessageToWebview({
				type: "providerModels",
				modelSourceResult: {
					requestId: request.requestId,
					sourceId: request.source.id,
					...payload,
				},
			})
		} catch (error) {
			await provider.postMessageToWebview({
				type: "providerModels",
				modelSourceResult: {
					requestId: request.requestId,
					sourceId: request.source.id,
					error: error instanceof Error ? error.message : String(error),
				},
			})
		}
	},

	startOpenRouterSignIn: async (ctx) => {
		await ctx.provider.startOpenRouterSignIn()
	},

	probeOpenAiCompatibleServer: async (ctx, message) => {
		const request = message.openAiServerProbeRequest
		if (!request) {
			return
		}

		const result = await probeOpenAiCompatibleServer({
			baseUrl: request.baseUrl,
			apiKey: request.apiKey,
			modelId: request.modelId,
			headers: request.headers,
		})

		await ctx.provider.postMessageToWebview({
			type: "openAiCompatibleServerProbeResult",
			openAiServerProbeResult: {
				requestId: request.requestId,
				...result,
			},
		})
	},

	lockApiConfigAcrossModes: async (ctx, message) => {
		const { provider } = ctx
		const enabled = message.bool ?? false
		await provider.context.workspaceState.update("lockApiConfigAcrossModes", enabled)

		await provider.postStateToWebviewWithoutClineMessages()
	},

	// Locking binds the shown profile to the mode first: with the workspace
	// lock on, the mode's stored binding may differ from the current profile.
	lockModeApiConfig: async (ctx, message) => {
		const { provider, getGlobalState, updateGlobalState } = ctx
		const mode = message.text as string
		const lockedModes = { ...getGlobalState("lockedApiConfigModes") }

		if (message.bool) {
			await provider.providerSettingsManager.setModeConfig(mode, message.values?.configId as string)
			lockedModes[mode] = true
		} else {
			delete lockedModes[mode]
		}

		await updateGlobalState("lockedApiConfigModes", lockedModes)
		await provider.postStateToWebviewWithoutClineMessages()
	},

	cliSessionStart: (ctx, message) =>
		replyToCli(ctx, "cliSessionStart", () => ctx.provider.startCliSession(message.text!, message.apiConfiguration)),

	// The CLI's /model: the profile runs in the current mode and is bound to it, as with loadApiConfiguration.
	cliSwitchProfile: (ctx, message) =>
		replyToCli(ctx, "cliSwitchProfile", () => ctx.provider.activateProviderProfile({ name: message.text! })),

	assignCurrentApiConfigToModes: async (ctx, message) => {
		const { provider } = ctx
		const configId = message.values?.configId as string | undefined
		const modeSlugs = (message.values?.modeSlugs as string[] | undefined) ?? []

		if (configId && modeSlugs.length > 0) {
			await provider.providerSettingsManager.setModeConfigs(modeSlugs, configId)
			await provider.postStateToWebviewWithoutClineMessages()
		}
	},

	toggleApiConfigPin: async (ctx, message) => {
		const { provider, getGlobalState, updateGlobalState } = ctx
		if (message.text) {
			const currentPinned = getGlobalState("pinnedApiConfigs") ?? {}
			const updatedPinned: Record<string, boolean> = { ...currentPinned }

			if (currentPinned[message.text]) {
				delete updatedPinned[message.text]
			} else {
				updatedPinned[message.text] = true
			}

			await updateGlobalState("pinnedApiConfigs", updatedPinned)
			await provider.postStateToWebviewWithoutClineMessages()
		}
	},

	enhancementApiConfigId: async (ctx, message) => {
		const { provider, updateGlobalState } = ctx
		await updateGlobalState("enhancementApiConfigId", message.text)
		await provider.postStateToWebviewWithoutClineMessages()
	},

	upsertApiConfiguration: async (ctx, message) => {
		const { provider } = ctx
		if (message.text && message.apiConfiguration) {
			await provider.upsertProviderProfile(message.text, message.apiConfiguration)
		}
	},

	renameApiConfiguration: async (ctx, message) => {
		const { provider } = ctx
		if (message.values) {
			try {
				const { oldName, newName } = message.values

				if (oldName === newName) {
					return
				}

				await provider.providerSettingsManager.renameConfig(oldName, newName)

				// Re-activate to update the global settings related to the
				// currently activated provider profile.
				await provider.activateProviderProfile({ name: newName })
			} catch (error) {
				logger.error(`Error rename api configuration: ${serializeError(error)}`)

				const errorMessage = error instanceof Error ? error.message : String(error)
				vscode.window.showErrorMessage(t("common:errors.rename_api_config") + ": " + errorMessage)
			}
		}
	},

	loadApiConfiguration: async (ctx, message) => {
		const { provider } = ctx
		if (message.text) {
			try {
				await provider.activateProviderProfile({ name: message.text })
			} catch (error) {
				logger.error(`Error load api configuration: ${serializeError(error)}`)
				const errorMessage = error instanceof Error ? error.message : String(error)
				vscode.window.showErrorMessage(t("common:errors.load_api_config") + ": " + errorMessage)
			}
		}
	},

	loadApiConfigurationById: async (ctx, message) => {
		const { provider } = ctx
		if (message.text) {
			try {
				await provider.activateProviderProfile({ id: message.text })
			} catch (error) {
				logger.error(`Error load api configuration by ID: ${serializeError(error)}`)
				const errorMessage = error instanceof Error ? error.message : String(error)
				vscode.window.showErrorMessage(t("common:errors.load_api_config") + ": " + errorMessage)
			}
		}
	},

	deleteApiConfiguration: async (ctx, message) => {
		const { provider } = ctx
		if (message.text) {
			const answer = await vscode.window.showInformationMessage(
				t("common:confirmation.delete_config_profile"),
				{ modal: true },
				t("common:answers.yes"),
			)

			if (answer !== t("common:answers.yes")) {
				return
			}

			const oldName = message.text

			const newName = (await provider.providerSettingsManager.listConfig()).filter((c) => c.name !== oldName)[0]
				?.name

			if (!newName) {
				vscode.window.showErrorMessage(t("common:errors.delete_api_config"))
				return
			}

			try {
				await provider.providerSettingsManager.deleteConfig(oldName)
				await provider.activateProviderProfile({ name: newName })
			} catch (error) {
				logAndToast(ctx, "Error delete api configuration: ", error, "common:errors.delete_api_config")
			}
		}
	},
}
