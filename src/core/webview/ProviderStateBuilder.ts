import * as vscode from "vscode"

import {
	type CloudOrganizationMembership,
	type CloudUserInfo,
	type ExtensionState,
	type HistoryItem,
	type McpServer,
	type ModeConfig,
	type OrganizationAllowList,
	type ProviderName,
	type RunningTaskStatus,
	type TumbleCodeSettings,
	type SubagentSummary,
	ORGANIZATION_ALLOW_ALL,
	SETTINGS_DEFAULT_KEYS,
	isRetiredProvider,
	resolveSettings,
	formatLanguage,
} from "@tumble-code/types"
import { CloudService, getTumbleCodeApiUrl } from "@tumble-code/cloud"

import { Package } from "../../shared/package"
import { defaultModeSlug } from "../../shared/modes"
import { EMBEDDING_MODEL_PROFILES } from "../../shared/embeddingModels"
import { resolveCustomSoundUri } from "../../integrations/misc/custom-sounds"
import { perfCounters } from "../../utils/perfCounters"
import { getRemoteControlStatus } from "../../extension/remoteControlStatus"

import type { ContextProxy } from "../config/ContextProxy"
import type { Task } from "../task/Task"
import type { TaskHistoryStore } from "../task-persistence"
import { sanitizeCommandList } from "../auto-approval/sanitizeCommandList"
import { logger } from "../../utils/logging"

/** What `ClineProvider.getState()` returns: the settings accessor of the extension host. */
export type ProviderState = Omit<
	ExtensionState,
	"clineMessages" | "renderContext" | "hasOpenedModeSelector" | "version" | "shouldShowAnnouncement"
>

/**
 * A state for a full push to the webview: the whole `ExtensionState`, except
 * that `taskHistory` is left out when the view already holds the current one
 * (see {@link ProviderStateBuilder.getStateToPostToWebview}).
 */
export type WebviewStatePush = Omit<ExtensionState, "taskHistory"> & Partial<Pick<ExtensionState, "taskHistory">>

/**
 * Which task history a webview state carries: `true` the whole history,
 * `false` an empty placeholder (the caller strips it), `"whenChanged"` the
 * whole history only when it changed since the last full push to this
 * provider's view, and no `taskHistory` key otherwise.
 */
export type TaskHistoryInclusion = boolean | "whenChanged"

/** Settings that `getState()` exposes as stored, without a default. */
const PASSTHROUGH_SETTING_KEYS = [
	"lastShownAnnouncementId",
	"customInstructions",
	"apiModelId",
	"allowedMaxRequests",
	"allowedMaxCost",
	// "" means "use the current profile" (decision 18); it is posted as "" so
	// the Settings view shows the cleared value.
	"autoCondenseContextApiConfigId",
	"memoryWriterApiConfigId",
	// The Memory tab edits these. Without them in the push it showed its own
	// defaults and Save sent those back over the stored values. ContextProxy
	// only passes them through (no migration); an unset or ""
	// autoMemoryDirectory means the default folder. The enable flags and
	// dream thresholds are SETTINGS_DEFAULTS keys, so they are already
	// covered by the resolved-settings pick above.
	"autoMemoryDirectory",
	"autoMemoryShareWithClaudeCode",
	"terminalProfile",
	"enhancementApiConfigId",
	"disabledTools",
	"customCondensingPrompt",
	// Unset means "follow the task's model" (resolveMaxInlineToolResultBytes).
	"maxInlineToolResultBytes",
] as const satisfies readonly (keyof TumbleCodeSettings)[]

/**
 * Keys `getState()` carries for host code that the webview state never had.
 * Kept out of the posted state so its shape stays what the webview knows.
 */
const HOST_ONLY_KEYS = ["lastShownAnnouncementId", "apiModelId", "diagnosticsEnabled"] as const

const CLOUD_ORGANIZATIONS_CACHE_DURATION_MS = 5 * 1000

const pick = <T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> => {
	const picked = {} as Pick<T, K>
	for (const key of keys) {
		picked[key] = source[key]
	}
	return picked
}

/**
 * The settings with every default applied: the static table from
 * `@tumble-code/types` plus the defaults only the extension host knows (the
 * first built-in mode, the VS Code display language, the embedding-model
 * registry).
 */
const resolveHostSettings = <T extends Partial<TumbleCodeSettings>>(values: T) => {
	const settings = resolveSettings(values)
	return {
		settings,
		mode: values.mode ?? defaultModeSlug,
		language: values.language ?? formatLanguage(vscode.env.language),
		codebaseIndexModels: values.codebaseIndexModels ?? EMBEDDING_MODEL_PROFILES,
	}
}

interface CloudFacts {
	cloudUserInfo: CloudUserInfo | null
	cloudIsAuthenticated: boolean
	sharingEnabled: boolean
	publicSharingEnabled: boolean
	organizationAllowList: OrganizationAllowList
	organizationSettingsVersion: number
	taskSyncEnabled: boolean
}

/**
 * Reads what the cloud service knows, one fact at a time: a missing or
 * failing CloudService leaves the signed-out value of that fact and logs why.
 */
async function readCloudFacts(): Promise<CloudFacts> {
	// Synchronous facts are read without an await, so a state build takes as
	// many microtask turns as before CORE-R1 (timing-sensitive callers exist).
	const logFailure = (what: string, error: unknown) =>
		logger.error(`[getState] failed to get ${what}: ${error instanceof Error ? error.message : String(error)}`)

	let organizationAllowList: OrganizationAllowList = ORGANIZATION_ALLOW_ALL
	try {
		organizationAllowList = await CloudService.instance.getAllowList()
	} catch (error) {
		logFailure("organization allow list", error)
	}

	let cloudUserInfo: CloudUserInfo | null = null
	try {
		cloudUserInfo = CloudService.instance.getUserInfo()
	} catch (error) {
		logFailure("cloud user info", error)
	}

	let cloudIsAuthenticated = false
	try {
		cloudIsAuthenticated = CloudService.instance.isAuthenticated()
	} catch (error) {
		logFailure("cloud authentication state", error)
	}

	let sharingEnabled = false
	try {
		sharingEnabled = await CloudService.instance.canShareTask()
	} catch (error) {
		logFailure("sharing enabled state", error)
	}

	let publicSharingEnabled = false
	try {
		publicSharingEnabled = await CloudService.instance.canSharePublicly()
	} catch (error) {
		logFailure("public sharing enabled state", error)
	}

	let organizationSettingsVersion = -1
	try {
		if (CloudService.hasInstance()) {
			organizationSettingsVersion = CloudService.instance.getOrganizationSettings()?.version ?? -1
		}
	} catch (error) {
		logFailure("organization settings version", error)
	}

	let taskSyncEnabled = false
	try {
		taskSyncEnabled = CloudService.instance.isTaskSyncEnabled()
	} catch (error) {
		logFailure("task sync enabled state", error)
	}

	return {
		cloudUserInfo,
		cloudIsAuthenticated,
		sharingEnabled,
		publicSharingEnabled,
		organizationAllowList,
		organizationSettingsVersion,
		taskSyncEnabled,
	}
}

/**
 * The allowed and denied command lists that apply: the global-state list
 * merged with the VS Code setting of the same name (global state first,
 * duplicates and invalid entries dropped). `getState()` returns them, so the
 * approval decision (`checkAutoApproval`) and the webview see the same lists.
 *
 * The scopes differ on purpose. A denied command counts from every scope,
 * including a workspace's `.vscode/settings.json`: denying is always safe. An
 * allowed command counts only from the user settings: a cloned repository
 * must not be able to grant itself auto-execution.
 */
function resolveCommandList(key: "allowedCommands" | "deniedCommands", globalStateCommands?: string[]): string[] {
	const fromGlobalState = sanitizeCommandList(globalStateCommands)
	try {
		const scopes = vscode.workspace.getConfiguration(Package.name).inspect<string[]>(key)
		const fromSettings =
			key === "deniedCommands"
				? [scopes?.globalValue, scopes?.workspaceValue, scopes?.workspaceFolderValue].flatMap(
						sanitizeCommandList,
					)
				: sanitizeCommandList(scopes?.globalValue)
		return [...new Set([...fromGlobalState, ...fromSettings])]
	} catch (error) {
		logger.error(`Error reading the ${key} setting:`, error)
		return [...new Set(fromGlobalState)]
	}
}

/** What the builder needs from the provider, as narrow read-only callbacks. */
interface ProviderStateSources {
	contextProxy: Pick<ContextProxy, "getValues" | "getProviderSettings" | "globalStorageUri">
	getCustomModes(): Promise<ModeConfig[]>
	getCwd(): string
	getMcpServers(): McpServer[]
	isApiConfigLockedAcrossModes(): boolean
	/** The profile id bound to each mode, from the profile store. */
	getModeApiConfigs(): Promise<Record<string, string>>

	/** The provider's own `getState()`, so the webview state follows it (and test spies on it). */
	getState(): Promise<ProviderState>
	getTaskHistoryStore(): Promise<Pick<TaskHistoryStore, "get" | "getAll"> & { readonly revision?: number }>
	getCurrentTask(): Pick<Task, "taskId" | "clineMessages" | "todoList" | "messageQueueService"> | undefined
	/** Advances and returns the clineMessages sequence number (see ClineProvider.clineMessagesSeq). */
	nextClineMessagesSeq(): number
	listSubagents(): SubagentSummary[]
	getMemoryActivity(): { recall: number; write: number }
	/** The tasks that work right now in every panel of the window (see panelRegistry.runningTasks). */
	getRunningTasks(): Record<string, RunningTaskStatus>
	getWebview(): vscode.Webview | undefined
	getExtensionVersion(): string
	getStorageErrorMessage(): string
	getSettingsImportedAt(): number | undefined
	getHasOpenedModeSelector(): boolean | undefined
	latestAnnouncementId: string
	renderContext: "sidebar" | "editor"
}

/**
 * Builds the two views of the provider state (CORE-R1):
 * `getState()` = the resolved settings plus the cloud facts, and
 * `getStateToPostToWebview()` = `getState()` plus the view-only fields.
 */
export class ProviderStateBuilder {
	private cloudOrganizationsCache: CloudOrganizationMembership[] | null = null
	private cloudOrganizationsCacheTimestamp: number | null = null
	/**
	 * The {@link TaskHistoryStore.revision} of the history this provider's
	 * view received with its last full push, or undefined when the view may
	 * not hold the current one (nothing sent yet, a new or reloaded webview,
	 * an unavailable store). See {@link getStateToPostToWebview}.
	 */
	private viewTaskHistoryRevision: number | undefined

	constructor(private readonly sources: ProviderStateSources) {}

	/**
	 * Forgets which history the view holds, so its next full push carries the
	 * whole one. Called when a webview is resolved and when it reports that it
	 * launched (a reload starts from an empty history).
	 */
	forgetViewTaskHistory(): void {
		this.viewTaskHistoryRevision = undefined
	}

	async getState(): Promise<ProviderState> {
		perfCounters.add("getState")
		const stateValues = this.sources.contextProxy.getValues()
		const customModes = await this.sources.getCustomModes()

		// Retired providers fall back to the default provider.
		const apiProvider: ProviderName =
			stateValues.apiProvider && !isRetiredProvider(stateValues.apiProvider)
				? stateValues.apiProvider
				: "anthropic"

		const providerSettings = this.sources.contextProxy.getProviderSettings()

		if (!providerSettings.apiProvider) {
			providerSettings.apiProvider = apiProvider
		}

		const cloud = await readCloudFacts()
		const { settings, ...hostDefaults } = resolveHostSettings(stateValues)

		return {
			...pick(settings, SETTINGS_DEFAULT_KEYS),
			...pick(settings, PASSTHROUGH_SETTING_KEYS),
			...hostDefaults,
			allowedCommands: resolveCommandList("allowedCommands", settings.allowedCommands),
			deniedCommands: resolveCommandList("deniedCommands", settings.deniedCommands),
			pruneBeforeCondense: settings.pruneBeforeCondense,
			pruneToolResultBudget: settings.pruneToolResultBudget,
			codebaseIndexConfig: settings.codebaseIndexConfig,
			...cloud,
			apiConfiguration: providerSettings,
			// The plan-review write gate (checkAutoApproval) resolves relative
			// tool paths against cwd; TaskAskSay and subagent approval read it here.
			cwd: this.sources.getCwd(),
			customModes,
			mcpServers: this.sources.getMcpServers(),
			// `getState` is a hot path (system prompt building, auto-approval,
			// retry, plan review) that never reads task history, so it never
			// materializes it. Callers that need the history use
			// `getTaskHistory` or `getStateToPostToWebview`.
			taskHistory: [],
			lockApiConfigAcrossModes: this.sources.isApiConfigLockedAcrossModes(),
		}
	}

	/**
	 * The state for the webview. `includeTaskHistory` (default `true`) picks
	 * the history it carries, see {@link TaskHistoryInclusion}.
	 *
	 * `"whenChanged"` is for full pushes to this provider's view (CORE-R7):
	 * the history (about 4.5 MB on 1,000 tasks) goes out only when the store's
	 * {@link TaskHistoryStore.revision} differs from the one the view last
	 * received, and the key is left out otherwise; the webview keeps its copy
	 * for an absent key and follows the targeted history messages in between.
	 * The revision is remembered only once the state is fully built, and
	 * {@link forgetViewTaskHistory} clears it for a new or reloaded webview.
	 */
	getStateToPostToWebview(options?: { includeTaskHistory?: boolean; incremental?: boolean }): Promise<ExtensionState>
	getStateToPostToWebview(options: {
		includeTaskHistory: TaskHistoryInclusion
		incremental?: boolean
	}): Promise<WebviewStatePush>
	async getStateToPostToWebview(
		options: { includeTaskHistory?: TaskHistoryInclusion; incremental?: boolean } = {},
	): Promise<WebviewStatePush> {
		const { includeTaskHistory = true, incremental = false } = options
		// Ensure the store is initialized before reading task history. Even
		// when `includeTaskHistory` is false we still await readiness so the
		// cache is populated for `currentTaskItem` lookups below.
		//
		// When the store is down, degrade instead of throwing: the state is
		// built with an EMPTY history so settings, profiles and chat keep
		// working when only the history store is unavailable. The failure was
		// already reported as a persistent storage error by the provider
		// (surfaced below via `storageErrorMessage`).
		let taskHistoryStore: (Pick<TaskHistoryStore, "get" | "getAll"> & { readonly revision?: number }) | undefined
		try {
			taskHistoryStore = await this.sources.getTaskHistoryStore()
		} catch (error) {
			logger.warn(
				`[state] TaskHistoryStore unavailable, sending empty history: ${error instanceof Error ? error.message : String(error)}`,
			)
		}

		// An unreadable profile store must not block the rest of the state.
		let modeApiConfigs: Record<string, string> = {}
		try {
			modeApiConfigs = await this.sources.getModeApiConfigs()
		} catch (error) {
			logger.warn(
				`[state] provider profiles unreadable, sending no mode bindings: ${error instanceof Error ? error.message : String(error)}`,
			)
		}

		const state = await this.sources.getState()
		// Resolve again: a no-op for the real getState(), and it keeps every
		// default in place when getState() is replaced (tests, partial states).
		const { settings, ...hostDefaults } = resolveHostSettings(state as Partial<TumbleCodeSettings>)
		const {
			lastShownAnnouncementId: _lastShownAnnouncementId,
			apiModelId: _apiModelId,
			diagnosticsEnabled: _diagnosticsEnabled,
			// `resolveSettings` preserves extra keys from `getState()`, so strip
			// `mcpServers` here: the webview reducer ignores it inside
			// `case "state"` and updates come exclusively via `case "mcpServers"`.
			mcpServers: _mcpServers,
			...shared
		} = settings as typeof settings & Record<(typeof HOST_ONLY_KEYS)[number], unknown> & { mcpServers?: unknown }

		const cloudOrganizations = await this.getCloudOrganizations()
		const currentTask = this.sources.getCurrentTask()
		// Incremental pushes (`messageAdded`) omit fields the webview reducer
		// preserves from the preceding full push so every new chat message
		// avoids redundant FS checks, dynamic OAuth lookups, and static data.
		const customSoundUris = incremental ? undefined : await this.resolveCustomSoundUris(settings)
		const history = this.selectTaskHistory(includeTaskHistory, taskHistoryStore)

		const webviewState: WebviewStatePush = {
			...(shared as unknown as ExtensionState),
			...hostDefaults,
			version: this.sources.getExtensionVersion(),
			// Empty string means "no storage error" (postMessage drops
			// undefined keys, so only an explicit value can clear the
			// webview's banner).
			storageErrorMessage: this.sources.getStorageErrorMessage(),
			cloudIsAuthenticated: state.cloudIsAuthenticated ?? false,
			remoteControlStatus: getRemoteControlStatus(),
			sharingEnabled: state.sharingEnabled ?? false,
			publicSharingEnabled: state.publicSharingEnabled ?? false,
			lockApiConfigAcrossModes: state.lockApiConfigAcrossModes ?? false,
			modeApiConfigs,
			uriScheme: vscode.env.uriScheme,
			currentTaskId: currentTask?.taskId,
			currentTaskItem: currentTask?.taskId ? taskHistoryStore?.get(currentTask.taskId) : undefined,
			clineMessages: currentTask?.clineMessages || [],
			// Numbered here, synchronously with the read above (see ClineProvider.clineMessagesSeq).
			clineMessagesSeq: this.sources.nextClineMessagesSeq(),
			subagents: this.sources.listSubagents(),
			memoryActivity: { ...this.sources.getMemoryActivity() },
			runningTasks: this.sources.getRunningTasks(),
			currentTaskTodos: currentTask?.todoList || [],
			messageQueue: currentTask?.messageQueueService?.messages,
			// Only materialize the full history when the caller needs it. The
			// `postStateToWebviewWithout*` variants pass `includeTaskHistory:
			// false`, so this hot path (every chat message update, every
			// cloud or mode event) never calls `getAll()`; the webview keeps
			// its list in sync through the targeted history messages. Left
			// out below when the view already holds it ("whenChanged").
			taskHistory: history.items ?? [],
			...(customSoundUris !== undefined ? { customSoundUris } : {}),
			shouldShowAnnouncement: state.lastShownAnnouncementId !== this.sources.latestAnnouncementId,
			// `mcpServers` is intentionally omitted: the webview reducer ignores
			// it inside `case "state"` and receives updates exclusively via the
			// dedicated `mcpServers` message (McpHub and webviewDidLaunch).
			renderContext: this.sources.renderContext,
			settingsImportedAt: this.sources.getSettingsImportedAt(),
			cloudOrganizations,
			// No pre-filled embedding dimension: the code-index form sends every
			// field back on save, so a view-only default would be stored as if
			// the user had entered it (DEF-C42). Unset means "use the model's own
			// dimension"; the form shows its placeholder instead.
			codebaseIndexConfig: settings.codebaseIndexConfig,
			cloudApiUrl: getTumbleCodeApiUrl(),
			hasOpenedModeSelector: this.sources.getHasOpenedModeSelector() ?? false,
			// Read after `clineMessages` / `clineMessagesSeq` above so overlapping
			// state builds keep their snapshot sequence ordering intact.
			...(incremental
				? {}
				: {
						openAiCodexIsAuthenticated: await (async () => {
							try {
								const { openAiCodexOAuthManager } =
									await import("../../integrations/openai-codex/oauth")
								return await openAiCodexOAuthManager.getAuthenticationStatus()
							} catch {
								return false
							}
						})(),
					}),
			debug: vscode.workspace.getConfiguration(Package.name).get<boolean>("debug", false),
		}

		if (incremental) {
			delete webviewState.codebaseIndexModels
		}

		if (includeTaskHistory === "whenChanged") {
			if (history.items === undefined) {
				delete webviewState.taskHistory
			} else {
				// Remembered only now that the state is built: the caller posts it next.
				this.viewTaskHistoryRevision = history.revision
			}
		}

		return webviewState
	}

	/**
	 * The history a webview state carries, read synchronously with the rest of
	 * the view state. `items` undefined means "leave the key out"; `revision`
	 * is what the view holds once it received `items` (undefined when unknown:
	 * no store, or a store without revisions).
	 */
	private selectTaskHistory(
		includeTaskHistory: TaskHistoryInclusion,
		taskHistoryStore: (Pick<TaskHistoryStore, "getAll"> & { readonly revision?: number }) | undefined,
	): { items: HistoryItem[] | undefined; revision: number | undefined } {
		if (!includeTaskHistory || !taskHistoryStore) {
			// No store: the degraded empty history, which the view must not
			// mistake for the current one later.
			return { items: [], revision: undefined }
		}

		const revision = typeof taskHistoryStore.revision === "number" ? taskHistoryStore.revision : undefined

		if (
			includeTaskHistory === "whenChanged" &&
			revision !== undefined &&
			revision === this.viewTaskHistoryRevision
		) {
			return { items: undefined, revision }
		}

		return {
			items: taskHistoryStore.getAll().filter((item: HistoryItem) => item.ts && item.task),
			revision,
		}
	}

	/** Organization memberships for the account menu, cached for a few seconds. */
	private async getCloudOrganizations(): Promise<CloudOrganizationMembership[]> {
		try {
			if (CloudService.instance.isCloudAgent) {
				return []
			}

			const now = Date.now()

			if (
				this.cloudOrganizationsCache !== null &&
				this.cloudOrganizationsCacheTimestamp !== null &&
				now - this.cloudOrganizationsCacheTimestamp < CLOUD_ORGANIZATIONS_CACHE_DURATION_MS
			) {
				return this.cloudOrganizationsCache
			}

			const organizations = await CloudService.instance.getOrganizationMemberships()
			this.cloudOrganizationsCache = organizations
			this.cloudOrganizationsCacheTimestamp = now
			return organizations
		} catch {
			return []
		}
	}

	/** User-uploaded custom sound files as webview URIs (a missing entry means the built-in sound). */
	private async resolveCustomSoundUris(
		settings: Pick<
			TumbleCodeSettings,
			"customSoundCelebration" | "customSoundProgressLoop" | "customSoundNotification"
		>,
	): Promise<NonNullable<ExtensionState["customSoundUris"]>> {
		const customSoundUris: NonNullable<ExtensionState["customSoundUris"]> = {}
		const webview = this.sources.getWebview()

		if (webview) {
			const globalStoragePath = this.sources.contextProxy.globalStorageUri.fsPath
			const [celebrationUri, progressLoopUri, notificationUri] = await Promise.all([
				resolveCustomSoundUri(webview, globalStoragePath, settings.customSoundCelebration),
				resolveCustomSoundUri(webview, globalStoragePath, settings.customSoundProgressLoop),
				resolveCustomSoundUri(webview, globalStoragePath, settings.customSoundNotification),
			])
			if (celebrationUri) customSoundUris.celebration = celebrationUri
			if (progressLoopUri) customSoundUris.progress_loop = progressLoopUri
			if (notificationUri) customSoundUris.notification = notificationUri
		}

		return customSoundUris
	}
}
