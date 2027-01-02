import { toFlatProfile } from "@tumble-code/core"
import { safeWriteJson } from "@tumble-code/core/fs"
import os from "os"
import * as path from "path"
import fs from "fs/promises"

import * as vscode from "vscode"
import { z, ZodError } from "zod"

import {
	classifyProvider,
	globalSettingsSchema,
	parseProviderProfilesEnvelope,
	sameKeyDestination,
	type GlobalSettings,
	type PersistedProviderProfile,
	TelemetryEventName,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import { ProviderSettingsManager } from "./ProviderSettingsManager"
import { ContextProxy } from "./ContextProxy"
import { CustomModesManager } from "./CustomModesManager"
import { resolveDefaultSaveUri, saveLastExportPath } from "../../utils/export"
import { t } from "../../i18n"
import { logger } from "../../utils/logging"

export type ImportOptions = {
	providerSettingsManager: ProviderSettingsManager
	contextProxy: ContextProxy
	customModesManager: CustomModesManager
}

type ExportOptions = {
	providerSettingsManager: ProviderSettingsManager
	contextProxy: ContextProxy
}
type ImportWithProviderOptions = ImportOptions & {
	provider: {
		settingsImportedAt?: number
		postStateToWebview: () => Promise<void>
	}
}

const globalSettingsShape = globalSettingsSchema.shape as Record<keyof GlobalSettings, z.ZodTypeAny>

/**
 * Settings of removed features. Files exported by older versions still carry
 * them, so they are dropped without the "Unknown setting" warning.
 */
const REMOVED_GLOBAL_SETTINGS_KEYS: ReadonlySet<string> = new Set([
	// The image generation experiment.
	"imageGenerationProvider",
	"openRouterImageApiKey",
	"openRouterImageGenerationSelectedModel",
	// The experiments mechanism.
	"experiments",
])

function formatZodIssues(error: ZodError): string {
	return error.issues.map((issue) => `[${issue.path.join(".") || "value"}]: ${issue.message}`).join(", ")
}

/**
 * Validates imported global settings one key at a time so a single invalid or
 * unknown key is skipped (with a warning) instead of aborting the whole import.
 */
function sanitizeGlobalSettings(rawGlobalSettings: unknown): {
	sanitizedGlobalSettings: GlobalSettings
	warnings: string[]
} {
	const warnings: string[] = []
	const sanitizedGlobalSettings: Record<string, unknown> = {}

	if (typeof rawGlobalSettings === "undefined") {
		return { sanitizedGlobalSettings: sanitizedGlobalSettings as GlobalSettings, warnings }
	}

	if (typeof rawGlobalSettings !== "object" || rawGlobalSettings === null || Array.isArray(rawGlobalSettings)) {
		warnings.push(
			`Setting "globalSettings" was skipped: Expected object, received ${
				Array.isArray(rawGlobalSettings) ? "array" : typeof rawGlobalSettings
			}.`,
		)
		return { sanitizedGlobalSettings: sanitizedGlobalSettings as GlobalSettings, warnings }
	}

	for (const [key, rawValue] of Object.entries(rawGlobalSettings)) {
		const path = `globalSettings.${key}`
		const schema = globalSettingsShape[key as keyof GlobalSettings]

		if (REMOVED_GLOBAL_SETTINGS_KEYS.has(key)) {
			continue
		}

		if (!schema) {
			warnings.push(`Setting "${path}" was skipped: Unknown setting.`)
			continue
		}

		const result = schema.safeParse(rawValue)
		if (result.success) {
			sanitizedGlobalSettings[key] = result.data
		} else {
			warnings.push(`Setting "${path}" was skipped: ${formatZodIssues(result.error)}`)
		}
	}

	return { sanitizedGlobalSettings: sanitizedGlobalSettings as GlobalSettings, warnings }
}

/**
 * Imports configuration from a specific file path
 * Shares base functionality for import settings for both the manual
 * and automatic settings importing.
 *
 * The file's `providerProfiles` must be the current envelope (`schemaVersion: 2`,
 * what `exportSettings` writes); older files are rejected, not converted.
 * - Profiles of an unknown provider are skipped
 * - Profiles of a provider this version does not know are kept but unusable
 * - Warnings are returned for any issues encountered
 */
export async function importSettingsFromPath(
	filePath: string,
	{ providerSettingsManager, contextProxy, customModesManager }: ImportOptions,
) {
	const lenientSchema = z.object({
		providerProfiles: z.unknown(),
		globalSettings: z.unknown().optional(),
	})

	try {
		const previousProviderProfiles = await providerSettingsManager.readProfiles()

		const rawData = JSON.parse(await fs.readFile(filePath, "utf-8"))
		const { providerProfiles: rawProviderProfilesValue, globalSettings: rawGlobalSettings } =
			lenientSchema.parse(rawData)
		let importedProfiles
		try {
			importedProfiles = parseProviderProfilesEnvelope(rawProviderProfilesValue).data
		} catch (error) {
			if (error instanceof z.ZodError) {
				for (const issue of error.issues) {
					issue.path.unshift("providerProfiles")
				}
			}
			throw error
		}

		// Track warnings for profiles that had issues
		const warnings: string[] = []
		const validApiConfigs: Record<string, PersistedProviderProfile> = {}
		// An imported profile that replaces a local one of the same name keeps the
		// local id, so the secrets stored for that id stay attached to it, but only
		// when it sends them to the same server. Otherwise it gets an id no local
		// profile holds, and no key.
		const newIds: Record<string, string> = {}
		const idsInUse = new Set(Object.values(previousProviderProfiles.apiConfigs).map(({ id }) => id))

		for (const [configName, profile] of Object.entries(importedProfiles.apiConfigs)) {
			const { providerId } = profile.provider
			if (providerId === "unknown") {
				warnings.push(`Profile "${configName}" was skipped: apiProvider: Invalid provider`)
				continue
			}
			if (classifyProvider(providerId) === "unknown") {
				warnings.push(
					`Profile "${configName}": Unknown provider "${providerId}" was preserved but cannot be used by this version.`,
				)
			}
			const local = previousProviderProfiles.apiConfigs[configName]
			let id = profile.id
			if (local && sameKeyDestination(toFlatProfile(local, undefined), toFlatProfile(profile, undefined))) {
				id = local.id
			} else if (idsInUse.has(id)) {
				id = providerSettingsManager.generateId()
			}
			// Without an id the profile would be stored nameless, and a local
			// profile it replaces would lose its id along with the secrets kept
			// under it. Neither `newIds` entry applies: there was no imported id.
			if (!id) {
				id = providerSettingsManager.generateId()
			}
			if (profile.id && id && profile.id !== id) {
				newIds[profile.id] = id
			}
			validApiConfigs[configName] = { ...profile, id }
		}

		// If no valid configs were imported and there were issues, report them
		if (Object.keys(validApiConfigs).length === 0 && warnings.length > 0) {
			return {
				success: false,
				error: `No valid profiles could be imported:\n${warnings.join("\n")}`,
			}
		}

		// Determine the currentApiConfigName:
		// 1. If the imported currentApiConfigName exists in validApiConfigs, use it
		// 2. Otherwise, fall back to the first valid imported profile
		// 3. If no valid profiles were imported, keep the previous currentApiConfigName
		let currentApiConfigName = importedProfiles.currentApiConfigName
		const validProfileNames = Object.keys(validApiConfigs)
		if (!validApiConfigs[currentApiConfigName]) {
			if (validProfileNames.length > 0) {
				currentApiConfigName = validProfileNames[0]
				warnings.push(
					`Profile "${importedProfiles.currentApiConfigName}" was not available; defaulting to "${currentApiConfigName}".`,
				)
			} else {
				// No valid imported profiles; keep the existing currentApiConfigName
				currentApiConfigName = previousProviderProfiles.currentApiConfigName
			}
		}

		const importedModeApiConfigs = Object.fromEntries(
			Object.entries(importedProfiles.modeApiConfigs ?? {}).map(([mode, id]) => [mode, newIds[id] ?? id]),
		)

		const providerProfiles = {
			currentApiConfigName,
			apiConfigs: {
				...previousProviderProfiles.apiConfigs,
				...validApiConfigs,
			},
			modeApiConfigs: {
				...previousProviderProfiles.modeApiConfigs,
				...importedModeApiConfigs,
			},
			...(previousProviderProfiles.cloudProfileIds
				? { cloudProfileIds: previousProviderProfiles.cloudProfileIds }
				: {}),
		}

		const { sanitizedGlobalSettings, warnings: globalSettingsWarnings } = sanitizeGlobalSettings(rawGlobalSettings)
		warnings.push(...globalSettingsWarnings)

		await Promise.all(
			(sanitizedGlobalSettings.customModes ?? []).map((mode) =>
				customModesManager.updateCustomMode(mode.slug, mode),
			),
		)

		// OpenAI Compatible settings are now correctly stored in codebaseIndexConfig
		// They will be imported automatically with the config - no special handling needed

		await providerSettingsManager.import(providerProfiles)
		await contextProxy.setValues(sanitizedGlobalSettings)

		// Set the current provider.
		const currentProviderName = providerProfiles.currentApiConfigName
		contextProxy.setValue("currentApiConfigName", currentProviderName)

		// The context proxy keeps a copy of the current profile's settings (the
		// webview state reads it, see ProviderStateBuilder): refresh it from the
		// imported profile.
		if (providerProfiles.apiConfigs[currentProviderName]) {
			const { name: _name, ...currentProvider } = await providerSettingsManager.getProfile({
				name: currentProviderName,
			})
			contextProxy.setProviderSettings(currentProvider)
		}

		contextProxy.setValue("listApiConfigMeta", await providerSettingsManager.listConfig())

		return {
			providerProfiles,
			globalSettings: sanitizedGlobalSettings,
			success: true,
			warnings: warnings.length > 0 ? warnings : undefined,
		}
	} catch (e) {
		let error = "Unknown error"

		if (e instanceof ZodError) {
			error = e.issues.map((issue) => `[${issue.path.join(".")}]: ${issue.message}`).join("\n")
			TelemetryService.instance.capture(TelemetryEventName.SCHEMA_VALIDATION_ERROR, {
				schemaName: "ImportExport",
				error: e.format(),
			})
		} else if (e instanceof Error) {
			error = e.message
		}

		return { success: false, error }
	}
}

/**
 * Import settings from a file using a file dialog
 * @param options - Import options containing managers and proxy
 * @returns Promise resolving to import result
 */
export const importSettings = async ({ providerSettingsManager, contextProxy, customModesManager }: ImportOptions) => {
	// Use the last export path as a sensible default, falling back to Downloads
	const defaultUri = resolveDefaultSaveUri(contextProxy, "lastSettingsExportPath", "tumble-code-settings.json", {
		useWorkspace: false,
		fallbackDir: path.join(os.homedir(), "Downloads"),
	})

	const uris = await vscode.window.showOpenDialog({
		filters: { JSON: ["json"] },
		canSelectMany: false,
		defaultUri,
	})

	if (!uris) {
		return { success: false, error: "User cancelled file selection" }
	}

	return importSettingsFromPath(uris[0].fsPath, {
		providerSettingsManager,
		contextProxy,
		customModesManager,
	})
}

export const exportSettings = async ({ providerSettingsManager, contextProxy }: ExportOptions) => {
	const defaultUri = await resolveDefaultSaveUri(
		contextProxy,
		"lastSettingsExportPath",
		"tumble-code-settings.json",
		{
			useWorkspace: false,
			fallbackDir: path.join(os.homedir(), "Downloads"),
		},
	)

	const uri = await vscode.window.showSaveDialog({
		filters: { JSON: ["json"] },
		defaultUri,
	})

	if (!uri) {
		return
	}

	await saveLastExportPath(contextProxy, "lastSettingsExportPath", uri)

	try {
		const providerProfiles = await providerSettingsManager.export()
		const globalSettings = await contextProxy.export()

		// OpenAI Compatible settings are now correctly stored in codebaseIndexConfig
		// No workaround needed - they will be exported automatically with the config

		const dirname = path.dirname(uri.fsPath)
		await fs.mkdir(dirname, { recursive: true })
		await safeWriteJson(uri.fsPath, { providerProfiles, globalSettings }, { mode: 0o600 })

		// H1: secrets do NOT travel in exports: they live in the profile secret
		// store, never in the stored profiles. Surface this so users
		// know API keys must be re-entered on the import side (existing local
		// secrets are preserved by `importSettingsFromPath`).
		await vscode.window.showInformationMessage(
			t("common:info.settings_exported_no_secrets", {
				defaultValue:
					"Settings exported. API keys and other secrets are not included in the export file and must be re-entered after import.",
			}),
		)
	} catch (e) {
		logger.error("Failed to export settings:", e)
		// Don't re-throw - the UI will handle showing error messages
	}
}

/**
 * Import settings with complete UI feedback and provider state updates
 * @param options - Import options with provider instance
 * @param filePath - Optional file path to import from. If not provided, a file dialog will be shown.
 * @returns Promise that resolves when import is complete
 */
export const importSettingsWithFeedback = async (
	{ providerSettingsManager, contextProxy, customModesManager, provider }: ImportWithProviderOptions,
	filePath?: string,
) => {
	let result

	if (filePath) {
		// Validate file path and check if file exists
		try {
			// Check if file exists and is readable
			await fs.access(filePath, fs.constants.F_OK | fs.constants.R_OK)
			result = await importSettingsFromPath(filePath, {
				providerSettingsManager,
				contextProxy,
				customModesManager,
			})
		} catch (error) {
			result = {
				success: false,
				error: `Cannot access file at path "${filePath}": ${error instanceof Error ? error.message : "Unknown error"}`,
			}
		}
	} else {
		result = await importSettings({ providerSettingsManager, contextProxy, customModesManager })
	}

	if (result.success) {
		provider.settingsImportedAt = Date.now()
		await provider.postStateToWebview()
		// Reset immediately so the webview only treats this as a one-shot signal to
		// recover the UI after an import; otherwise a stale timestamp could re-trigger
		// navigation on subsequent state updates.
		provider.settingsImportedAt = undefined

		// Show warnings if any profiles had issues but were still imported (with modifications)
		if (result.warnings && result.warnings.length > 0) {
			// Log full details to the console for debugging
			logger.warn("Settings import completed with warnings:", result.warnings)

			// Show a short summary in the toast notification
			const count = result.warnings.length
			const summary =
				count === 1 ? `1 item had issues during import.` : `${count} items had issues during import.`
			await vscode.window.showWarningMessage(
				`${t("common:info.settings_imported")} ${summary} See Developer Tools console for details.`,
			)
		} else {
			await vscode.window.showInformationMessage(t("common:info.settings_imported"))
		}
	} else if (result.error) {
		await vscode.window.showErrorMessage(t("common:errors.settings_import_failed", { error: result.error }))
	}
}
