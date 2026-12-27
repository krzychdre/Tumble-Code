import type * as vscode from "vscode"

import {
	GLOBAL_STATE_KEYS,
	REMOVED_PROVIDER_SETTINGS_KEYS,
	migrateRemovedProviderSettings,
	type GlobalState,
} from "@tumble-code/types"

import { logger } from "../../../utils/logging"

/**
 * Secrets written by removed features. Nothing reads them any more, so
 * initialize() deletes them instead of leaving an API key behind.
 */
const REMOVED_SECRET_KEYS = ["openRouterImageApiKey"] as const

/** Deletes obsolete secret keys written by removed features. */
export function deleteRemovedSecrets(secrets: vscode.SecretStorage): Promise<void>[] {
	return REMOVED_SECRET_KEYS.map(async (key) => {
		try {
			await secrets.delete(key)
		} catch (error) {
			logger.error(
				`Error deleting removed secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	})
}

/**
 * `experiments` is a removed key. Background editing, stored there as `preventFocusDisruption`,
 * becomes its own setting; then the key is deleted.
 */
export async function migrateRemovedExperiments(
	globalState: vscode.Memento,
	updateGlobalState: <K extends keyof GlobalState>(key: K, value: GlobalState[K]) => Thenable<void>,
): Promise<void> {
	const stored = globalState.get<{ preventFocusDisruption?: boolean }>("experiments")
	if (stored === undefined) {
		return
	}

	if (stored.preventFocusDisruption === true) {
		await updateGlobalState("preventFocusDisruption", true)
	}
	await globalState.update("experiments", undefined)
}

/**
 * Carries global provider settings over removed keys and replaces old values
 * the way stored profiles are migrated, then drops the old keys.
 */
export async function migrateRemovedProviderState(
	globalState: vscode.Memento,
	stateCache: GlobalState,
	updateGlobalState: <K extends keyof GlobalState>(key: K, value: GlobalState[K]) => Thenable<void>,
): Promise<void> {
	const removed: Record<string, unknown> = {}
	for (const key of REMOVED_PROVIDER_SETTINGS_KEYS) {
		const value = globalState.get(key)
		if (value !== undefined) removed[key] = value
	}

	const migrated = migrateRemovedProviderSettings({ ...stateCache, ...removed }) as GlobalState
	for (const key of GLOBAL_STATE_KEYS) {
		if (migrated[key] !== stateCache[key]) {
			await updateGlobalState(key, migrated[key])
		}
	}

	for (const key of Object.keys(removed)) {
		await globalState.update(key, undefined)
	}
}
