import { type TumbleCodeSettings, SECRET_STATE_KEYS } from "@tumble-code/types"

import { logger } from "../../utils/logging"
import type { ContextProxy } from "./ContextProxy"
import { onDidChangeStoredProfiles, type ProviderSettingsManager } from "./ProviderSettingsManager"

const OPENAI_CODEX_CREDENTIALS_KEY = "openai-codex-oauth-credentials"

/** The credentials and custom header values of one settings object. */
function secretValuesOf(settings: Partial<TumbleCodeSettings>): string[] {
	return [
		...SECRET_STATE_KEYS.map((key) => settings[key]),
		settings.crawl4aiApiToken,
		...Object.values(settings.openAiHeaders ?? {}),
	].filter((value): value is string => typeof value === "string")
}

function extractCodexOAuthSecrets(raw: string | undefined): string[] {
	if (!raw) {
		return []
	}
	try {
		const parsed = JSON.parse(raw) as { tokens?: { access_token?: unknown; refresh_token?: unknown } } | null
		if (!parsed || typeof parsed !== "object" || !parsed.tokens || typeof parsed.tokens !== "object") {
			return []
		}
		return [parsed.tokens.access_token, parsed.tokens.refresh_token].filter(
			(value): value is string => typeof value === "string",
		)
	} catch {
		return []
	}
}

/**
 * The values the cloud must never receive: the credentials and custom header values of
 * the live settings and of every stored provider profile, and the code-index keys. The
 * cloud reads `get` on every send, so the list is kept in memory and read again whenever
 * the stored profiles change (the settings file, also when edited by hand) and, by the
 * caller, whenever the extension's secret storage changes (the code-index keys).
 */
export class CloudSecretValues {
	private values: readonly string[] = []
	private readonly profilesSubscription = onDidChangeStoredProfiles(() => void this.refresh())

	constructor(
		private readonly contextProxy: ContextProxy,
		private readonly providerSettingsManager: ProviderSettingsManager,
	) {}

	readonly get = (): readonly string[] => this.values

	dispose() {
		this.profilesSubscription.dispose()
	}

	/** Never throws: on a failed read the previous values stay. */
	async refresh(): Promise<void> {
		try {
			const profiles = await this.providerSettingsManager.listProfileSettings()
			const codexRaw = await this.contextProxy.getRawSecret?.(OPENAI_CODEX_CREDENTIALS_KEY).catch(() => undefined)
			this.values = [
				...[this.contextProxy.getValues(), ...profiles].flatMap(secretValuesOf),
				...extractCodexOAuthSecrets(codexRaw),
			]
		} catch (error) {
			logger.error(
				`[CloudSecretValues] reading the stored secrets failed: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}
}
