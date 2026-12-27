import type { ExtensionContext } from "vscode"

import { parseProviderProfilesEnvelope, readCliRuntimeEnv, type ProviderProfilesData } from "@tumble-code/types"
import type { ProfileSecrets } from "@tumble-code/core"

/** Set in VS Code's global state once this machine's secret-storage profiles are in the settings file. */
export const PROFILES_MOVED_FLAG = "providerProfilesMovedToSettingsFile"

/** The keys VS Code kept by profile id; a record that is not a JSON object moves no keys. */
function parseLegacySecrets(value: string | undefined): ProfileSecrets {
	try {
		const parsed: unknown = value ? JSON.parse(value) : {}
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as ProfileSecrets) : {}
	} catch {
		return {}
	}
}

/**
 * Reads the profiles and keys VS Code kept in its secret storage before they moved
 * to the settings file, once per machine. The entries stay in secret storage: under
 * Remote-SSH local and remote hosts share it, and each host moves them into its own file.
 * In the CLI the storage is the shim's, not the user's, so it is not read.
 */
export async function readSecretStorageProfilesToMove(
	context: ExtensionContext,
	secretsKey: string,
	profileSecretsKey: string,
): Promise<{ data: ProviderProfilesData; secrets: ProfileSecrets } | undefined> {
	if (readCliRuntimeEnv(process.env).isCliRuntime || context.globalState.get(PROFILES_MOVED_FLAG)) {
		return undefined
	}

	const content = await context.secrets.get(secretsKey)
	if (!content) {
		await context.globalState.update(PROFILES_MOVED_FLAG, true)
		return undefined
	}

	const { currentApiConfigName, apiConfigs, modeApiConfigs, cloudProfileIds } = parseProviderProfilesEnvelope(
		JSON.parse(content),
	).data
	const secrets = await context.secrets.get(profileSecretsKey)
	return {
		data: { currentApiConfigName, apiConfigs, modeApiConfigs, ...(cloudProfileIds ? { cloudProfileIds } : {}) },
		secrets: parseLegacySecrets(secrets),
	}
}
