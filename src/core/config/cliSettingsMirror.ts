import fs from "fs/promises"

import type { ExtensionContext } from "vscode"

import {
	CODEBASE_INDEX_EMBEDDER_SECRET_KEYS,
	GLOBAL_SETTINGS_KEYS,
	type GlobalSettings,
	type SecretState,
} from "@tumble-code/types"
import { parseJsonFile, withLockedJsonTransaction } from "@tumble-code/core"

import { logger } from "../../utils/logging"
import type { ContextProxy } from "./ContextProxy"

/**
 * The editor's global settings, mirrored into the `vscode` section of
 * ~/.roo/settings.json, so the CLI runs the engine the way the editor does;
 * the CLI applies the section under its own keys
 * (apps/cli/src/commands/cli/run.ts). The provider profiles need no copy: both
 * read them from the `profiles` section of the same file. The mirror writes
 * only its section.
 */

type GlobalSettingsKey = keyof GlobalSettings

/** Global settings that stay out of the CLI. */
const NOT_MIRRORED: ReadonlySet<GlobalSettingsKey> = new Set<GlobalSettingsKey>([
	// Approvals: the CLI has its own (requireApproval, --dangerously-skip-permissions).
	"autoApprovalEnabled",
	"autoApprovalMode",
	"alwaysAllowReadOnly",
	"alwaysAllowReadOnlyOutsideWorkspace",
	"alwaysAllowWrite",
	"alwaysAllowWriteOutsideWorkspace",
	"alwaysAllowWriteProtected",
	"alwaysAllowMcp",
	"alwaysAllowModeSwitch",
	"alwaysAllowSubtasks",
	"alwaysApprovePlan",
	"alwaysAllowExecute",
	"alwaysAllowFollowupQuestions",
	"followupAutoApproveTimeoutMs",
	"allowedCommands",
	"deniedCommands",
	"allowedMaxRequests",
	"allowedMaxCost",
	// The active profile and the profile choices: the CLI keeps its own.
	"currentApiConfigName",
	"listApiConfigMeta",
	"pinnedApiConfigs",
	"lockedApiConfigModes",
	"memoryWriterApiConfigId",
	"autoCondenseContextApiConfigId",
	"enhancementApiConfigId",
	"profileThresholds",
	// VS Code's integrated terminal: the CLI runs commands in its own shell.
	"terminalShellIntegrationTimeout",
	"terminalShellIntegrationDisabled",
	"terminalCommandDelay",
	"terminalPowershellCounter",
	"terminalZshClearEolMark",
	"terminalZshOhMy",
	"terminalZshP10k",
	"terminalZdotdir",
	"terminalProfile",
	"execaShellPath",
	// The embedder model catalog the code index settings list; the config itself is mirrored.
	"codebaseIndexModels",
	// Custom modes live in their own file, which the CLI reads from its own store.
	"customModes",
	// The editor's own state and view.
	"mode",
	"lastShownAnnouncementId",
	"dismissedUpsells",
	"soundEnabled",
	"soundVolume",
	"customSoundCelebration",
	"customSoundCelebrationOriginal",
	"customSoundProgressLoop",
	"customSoundProgressLoopOriginal",
	"customSoundNotification",
	"customSoundNotificationOriginal",
	"historyPreviewCollapsed",
	"reasoningBlockCollapsed",
	"enterBehavior",
	"uiDensity",
	"hasOpenedModeSelector",
	"lastModeExportPath",
	"lastModeImportPath",
	"lastSettingsExportPath",
	"lastTaskExportPath",
	"lastImageSavePath",
	"worktreeAutoOpenPath",
	"showWorktreesInHomeScreen",
])

/** What the extension writes under `vscode` in the settings file. */
export interface VscodeSection {
	/** The editor's global settings the CLI applies, set values only. */
	settings: Partial<GlobalSettings>
	/**
	 * The keys the code index runs with: the active embedder's and Qdrant's, the only secrets in the
	 * section (the CLI cannot index without them, and the owner chose to carry them).
	 */
	codeIndexSecrets: Partial<SecretState>
}

/** The section for the editor's current settings. */
export function buildVscodeSection(contextProxy: Pick<ContextProxy, "getValue" | "getSecret">): VscodeSection {
	const settings: Record<string, unknown> = {}
	for (const key of GLOBAL_SETTINGS_KEYS) {
		const value = contextProxy.getValue(key)
		if (!NOT_MIRRORED.has(key) && value !== undefined) {
			settings[key] = value
		}
	}
	const embedder = contextProxy.getValue("codebaseIndexConfig")?.codebaseIndexEmbedderProvider
	const codeIndexSecrets: Record<string, string> = {}
	for (const key of [embedder && CODEBASE_INDEX_EMBEDDER_SECRET_KEYS[embedder], "codeIndexQdrantApiKey"] as const) {
		const value = key && contextProxy.getSecret(key)
		if (value) {
			codeIndexSecrets[key] = value
		}
	}
	return { settings, codeIndexSecrets }
}

function isDeepEqual(a: unknown, b: unknown): boolean {
	if (a === b || Object.is(a, b)) {
		return true
	}
	if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
		return false
	}
	const aIsArray = Array.isArray(a)
	const bIsArray = Array.isArray(b)
	if (aIsArray !== bIsArray) {
		return false
	}
	if (aIsArray && bIsArray) {
		if (a.length !== b.length) {
			return false
		}
		for (let i = 0; i < a.length; i++) {
			if (!isDeepEqual(a[i] === undefined ? null : a[i], b[i] === undefined ? null : b[i])) {
				return false
			}
		}
		return true
	}
	const aRecord = a as Record<string, unknown>
	const bRecord = b as Record<string, unknown>
	const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined)
	const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined)
	if (aKeys.length !== bKeys.length) {
		return false
	}
	for (const key of aKeys) {
		if (!Object.hasOwn(bRecord, key) || !isDeepEqual(aRecord[key], bRecord[key])) {
			return false
		}
	}
	return true
}

/** Replace the `vscode` section of the settings file, keeping every other key; no write when nothing changed. */
export async function writeVscodeSection(settingsPath: string, section: VscodeSection): Promise<void> {
	await withLockedJsonTransaction(settingsPath, settingsPath, async (writeJson) => {
		let text = "{}"
		try {
			text = await fs.readFile(settingsPath, "utf-8")
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw error
			}
		}
		const parsed = parseJsonFile(text, settingsPath)
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error(`${settingsPath} root must be a JSON object`)
		}
		const existing = parsed as Record<string, unknown>
		if (!isDeepEqual(existing.vscode, section)) {
			// The file may hold an API key: only the user may read it.
			await writeJson({ ...existing, vscode: section }, { prettyPrint: true, mode: 0o600 })
		}
	})
}

/** Settings saved together arrive as many changes: one write after they settle. */
const MIRROR_DELAY_MS = 500

/**
 * Write the section now and after every change of a setting or of the secret
 * store, where the code index keys live. A failed write is logged and left
 * for the next change (a malformed file stays as the user wrote it).
 */
export function startCliSettingsMirror(
	context: ExtensionContext,
	contextProxy: ContextProxy,
	settingsPath: string,
): { dispose(): void } {
	let disposed = false
	let inFlight: Promise<void> = Promise.resolve()
	const write = (refreshSecrets = false) => {
		const run = async () => {
			if (disposed) {
				return
			}
			try {
				if (refreshSecrets) {
					await contextProxy.refreshSecrets()
				}
				if (disposed) {
					return
				}
				await writeVscodeSection(settingsPath, buildVscodeSection(contextProxy))
			} catch (error) {
				logger.error(
					`[cliSettingsMirror] Could not write ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}
		inFlight = inFlight.then(run, run)
		return inFlight
	}
	let timer: NodeJS.Timeout | undefined
	let shouldRefreshSecrets = false
	const schedule = (refreshSecrets = false) => {
		if (refreshSecrets) {
			shouldRefreshSecrets = true
		}
		clearTimeout(timer)
		timer = setTimeout(() => {
			const refresh = shouldRefreshSecrets
			shouldRefreshSecrets = false
			void write(refresh)
		}, MIRROR_DELAY_MS)
	}
	const subscriptions = [
		contextProxy.onDidChangeValues(() => schedule(false)),
		context.secrets.onDidChange(() => schedule(true)),
	]
	void write()
	return {
		dispose() {
			disposed = true
			clearTimeout(timer)
			subscriptions.forEach((subscription) => subscription.dispose())
		},
	}
}
