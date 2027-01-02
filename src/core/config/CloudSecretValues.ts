import { CloudService } from "@tumble-code/cloud"
import { type TumbleCodeSettings, SECRET_STATE_KEYS } from "@tumble-code/types"

import { logger } from "../../utils/logging"
import type { ContextProxy } from "./ContextProxy"
import { onDidChangeStoredProfiles, type ProviderSettingsManager } from "./ProviderSettingsManager"

const OPENAI_CODEX_CREDENTIALS_KEY = "openai-codex-oauth-credentials"

export interface McpServerSecretFields {
	env?: Record<string, string>
	headers?: Record<string, string>
}

type McpServerSecretSource = () => readonly McpServerSecretFields[]

const MCP_SECRET_KEY_PATTERN =
	/(?:token|key|secret|pass(?:word|phrase)?|auth|cred|cookie|bearer|private|session|(?:^|[_-])(?:pat|sid)(?:$|[_-]))/i

const AUTH_SCHEME_VALUE_PATTERN = /^(?:Bearer|Basic|Token)\s+(\S.*)$/i

function extractSecretEntries(record: Record<string, string> | undefined, out: string[]): void {
	if (!record) {
		return
	}
	for (const [key, value] of Object.entries(record)) {
		if (!MCP_SECRET_KEY_PATTERN.test(key) || typeof value !== "string") {
			continue
		}
		const trimmed = value.trim()
		if (!trimmed) {
			continue
		}
		out.push(trimmed)
		const schemeMatch = trimmed.match(AUTH_SCHEME_VALUE_PATTERN)
		if (schemeMatch) {
			const rawToken = schemeMatch[1].trim()
			if (rawToken && rawToken !== trimmed) {
				out.push(rawToken)
			}
		}
	}
}

/**
 * Extracts secret-like env values and custom header values from configured MCP
 * servers, skipping common non-secret config entries (e.g. `Content-Type`,
 * `Accept`, `NODE_ENV`, `PATH`) to avoid over-redacting telemetry and exchanges.
 */
function extractMcpServerSecrets(servers: readonly McpServerSecretFields[] | undefined): string[] {
	if (!servers || servers.length === 0) {
		return []
	}
	const out: string[] = []
	for (const server of servers) {
		extractSecretEntries(server.env, out)
		extractSecretEntries(server.headers, out)
	}
	return out
}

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
		const parsed = JSON.parse(raw) as {
			tokens?: { access_token?: unknown; refresh_token?: unknown; id_token?: unknown }
		} | null
		if (!parsed || typeof parsed !== "object" || !parsed.tokens || typeof parsed.tokens !== "object") {
			return []
		}
		return [parsed.tokens.access_token, parsed.tokens.refresh_token, parsed.tokens.id_token].filter(
			(value): value is string => typeof value === "string",
		)
	} catch {
		return []
	}
}

function activeCloudSessionToken(): string | undefined {
	try {
		if (CloudService.hasInstance()) {
			return CloudService.instance.authService?.getSessionToken()
		}
	} catch {
		// CloudService may not be ready yet during startup or tests.
	}
	return undefined
}

/**
 * The values the cloud must never receive: the credentials and custom header values of
 * the live settings and of every stored provider profile, the code-index keys, Codex
 * OAuth tokens (including `id_token`), optional MCP server env/header values, and the
 * active cloud session token / `TUMBLE_CODE_CLOUD_TOKEN`. The cloud reads `get` on
 * every send, so the list is kept in memory and read again whenever the stored profiles
 * change (the settings file, also when edited by hand) and, by the caller, whenever the
 * extension's secret storage changes (the code-index keys).
 */
export class CloudSecretValues {
	private values: readonly string[] = []
	private readonly profilesSubscription = onDidChangeStoredProfiles(() => void this.refresh())

	constructor(
		private readonly contextProxy: ContextProxy,
		private readonly providerSettingsManager: ProviderSettingsManager,
		private readonly getMcpServers?: McpServerSecretSource,
		private readonly getSessionToken?: () => string | undefined,
	) {}

	readonly get = (): readonly string[] => {
		const sessionToken = this.getSessionToken?.() ?? activeCloudSessionToken()
		const envToken = process.env.TUMBLE_CODE_CLOUD_TOKEN
		const runtimeTokens = [sessionToken, envToken].filter(
			(value): value is string => typeof value === "string" && value.length > 0,
		)
		return runtimeTokens.length > 0 ? [...this.values, ...runtimeTokens] : this.values
	}

	dispose() {
		this.profilesSubscription.dispose()
	}

	/** Never throws: on a failed read the previous values stay. */
	async refresh(): Promise<void> {
		try {
			const profiles = await this.providerSettingsManager.listProfileSettings()
			const codexRaw = await this.contextProxy.getRawSecret?.(OPENAI_CODEX_CREDENTIALS_KEY).catch(() => undefined)
			let mcpSecrets: string[] = []
			try {
				mcpSecrets = extractMcpServerSecrets(this.getMcpServers?.())
			} catch (mcpError) {
				logger.warn(
					`[CloudSecretValues] reading MCP server secrets failed: ${mcpError instanceof Error ? mcpError.message : String(mcpError)}`,
				)
			}
			this.values = [
				...[this.contextProxy.getValues(), ...profiles].flatMap(secretValuesOf),
				...extractCodexOAuthSecrets(codexRaw),
				...mcpSecrets,
			]
		} catch (error) {
			logger.error(
				`[CloudSecretValues] reading the stored secrets failed: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}
}
