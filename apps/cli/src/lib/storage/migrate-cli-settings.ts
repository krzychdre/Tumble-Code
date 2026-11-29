/**
 * The one move of ~/.roo/cli-settings.json, the CLI's own settings file, into
 * ~/.roo/settings.json, the file it shares with the VS Code extension. Its
 * provider connection becomes the provider profile `cli`; the keys the
 * profiles replace are dropped and named in the notice.
 */

import fs from "fs/promises"
import path from "path"

import { withLockedJsonTransaction } from "@tumble-code/core"

import { getProviderSettings, isSupportedProvider, resolveProviderIdAlias } from "@/lib/utils/provider-types.js"

import { getConfigDir } from "./config-dir.js"
import { getSettingsPath } from "./settings.js"

/** The keys of cli-settings.json that do not move as they are. */
interface OldOnlyKeys {
	provider?: string
	model?: string
	baseUrl?: string
	apiKey?: string
	apiKeyEnv?: string
	reasoningEffort?: unknown
	modes?: Record<string, unknown>
	models?: Record<string, unknown>
	vscode?: { settings?: unknown; codeIndexSecrets?: unknown }
}

/** True once this process moved the old file: the TUI then keeps the screen, so the notice stays visible. */
export let cliSettingsMoved = false

async function readJson(filePath: string): Promise<Record<string, unknown> | undefined> {
	try {
		return JSON.parse(await fs.readFile(filePath, "utf-8"))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined
		}
		throw error
	}
}

/** The profile the old connection makes, or the reason it makes none. */
function profileOf({ provider, apiKey, model, baseUrl }: OldOnlyKeys & { provider: string }) {
	const id = resolveProviderIdAlias(provider)
	if (!isSupportedProvider(id)) {
		return { problem: `the CLI does not know provider "${provider}"` }
	}
	try {
		return { profile: getProviderSettings(id, apiKey, model, baseUrl) }
	} catch (error) {
		return { problem: (error as Error).message }
	}
}

/**
 * Moves cli-settings.json into settings.json once, under the settings file's
 * lock, and returns the lines that tell the user what happened (none when
 * there was nothing to move). A cli-settings.json with only a `vscode`
 * section was written by an older extension and stays, so the backup of the
 * real one is never replaced.
 */
export async function migrateCliSettings(): Promise<string[]> {
	const oldPath = path.join(getConfigDir(), "cli-settings.json")
	const backupPath = `${oldPath}.bak`
	const settingsPath = getSettingsPath()

	// Most starts have nothing to move: skip the lock.
	if (!(await fs.stat(oldPath).catch(() => undefined))) {
		return []
	}

	return withLockedJsonTransaction(settingsPath, settingsPath, async (writeJson) => {
		const old = await readJson(oldPath)
		if (!old || Object.keys(old).every((key) => key === "vscode")) {
			return []
		}

		const { provider, model, baseUrl, apiKey, apiKeyEnv, reasoningEffort, modes, models, vscode, ...cliKeys } =
			old as OldOnlyKeys & Record<string, unknown>
		const file = (await readJson(settingsPath)) ?? {}
		const next: Record<string, unknown> = { ...cliKeys, ...file }
		const notices = [`Moved ${oldPath} into ${settingsPath}; the old file is now ${backupPath}.`]

		if (!file.vscode && vscode) {
			next.vscode = { settings: vscode.settings, codeIndexSecrets: vscode.codeIndexSecrets }
		}

		// Without `provider` the old CLI took the provider from its own extension state, which the profiles
		// replace: a profile guessed from it could send the key to another provider's server.
		const hasConnection =
			provider !== undefined || model !== undefined || baseUrl !== undefined || apiKey !== undefined
		if (hasConnection && file.profiles) {
			notices.push(
				"Its provider, model, baseUrl and apiKey were not moved: the provider profiles in the settings file stay as they are.",
			)
		} else if (hasConnection && provider === undefined) {
			notices.push("Its model, baseUrl and apiKey were not moved: without a provider they name no profile.")
		} else if (provider !== undefined) {
			const { profile, problem } = profileOf({ provider, model, baseUrl, apiKey })
			if (problem) {
				notices.push(`Its provider, model, baseUrl and apiKey were not moved: ${problem}.`)
			} else {
				next.profiles = { current: "cli", modes: {}, list: { cli: profile } }
				notices.push('Its provider, model, baseUrl and apiKey are now the provider profile "cli".')
			}
		}

		if (models) {
			notices.push(
				`Dropped models (${Object.keys(models).join(", ")}): a model's settings live in its provider profile.`,
			)
		}
		if (modes) {
			notices.push(
				`Dropped modes (${Object.keys(modes).join(", ")}): bind a profile to a mode with /model or in profiles.modes.`,
			)
		}
		if (apiKeyEnv) {
			notices.push(
				`Dropped apiKeyEnv (${apiKeyEnv}): put the key in the profile (an openai profile needs it there) or set the provider's own key variable (for example ANTHROPIC_API_KEY).`,
			)
		}
		if (reasoningEffort !== undefined) {
			notices.push("Dropped reasoningEffort: set the reasoning effort in the provider profile.")
		}

		// The file holds API keys: only the user may read it.
		await writeJson(next, { prettyPrint: true, mode: 0o600 })
		await fs.rename(oldPath, backupPath)
		await fs.chmod(backupPath, 0o600)
		cliSettingsMoved = true
		return notices
	})
}
