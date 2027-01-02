import EventEmitter from "events"

import axios from "axios"
import pWaitFor from "p-wait-for"
import * as vscode from "vscode"

import type {
	TaskProviderLike,
	TaskProviderEvents,
	GlobalState,
	ProviderSettings,
	TumbleCodeSettings,
	ProviderSettingsEntry,
	StaticAppProperties,
	GitProperties,
	TelemetryProperties,
	TelemetryPropertiesProvider,
	HistoryItem,
	ClineMessage,
	CreateTaskOptions,
	ExtensionMessage,
	ExtensionState,
	RunningTaskStatus,
} from "@tumble-code/types"
import {
	TumbleCodeEventName,
	openRouterDefaultModelId,
	readCliRuntimeEnv,
	SETTINGS_DEFAULTS,
	WebviewMessage,
} from "@tumble-code/types"
import { CloudService } from "@tumble-code/cloud"

import { Package } from "../../shared/package"
import { completeOpenRouterSignIn, startOpenRouterSignIn } from "./openRouterSignIn"
import { Mode } from "../../shared/modes"
import { EMBEDDING_MODEL_PROFILES } from "../../shared/embeddingModels"

import { Terminal, TERMINAL_SETTERS } from "../../integrations/terminal/Terminal"
import WorkspaceTracker from "../../integrations/workspace/WorkspaceTracker"

import { McpHub } from "../../services/mcp/McpHub"
import { McpServerManager } from "../../services/mcp/McpServerManager"
import { MarketplaceManager } from "../../services/marketplace"
import { CodeIndexManager } from "../../services/code-index/manager"
import { SkillsManager } from "../../services/skills/SkillsManager"

import { logger } from "../../utils/logging"
import { getWorkspacePath } from "../../utils/path"
import { perfCounters } from "../../utils/perfCounters"
import { OrganizationAllowListViolationError } from "../../utils/errors"

import { t } from "../../i18n"

import { getRuntimeProviderEntry } from "../../api/runtime-provider-registry"

import { ContextProxy } from "../config/ContextProxy"
import { ProviderSettingsManager } from "../config/ProviderSettingsManager"
import { CustomModesManager } from "../config/CustomModesManager"
import { Task } from "../task/Task"
import type { ImageCapableMode } from "../tools/helpers/imageHelpers"

import { webviewMessageHandler } from "./webviewMessageHandler"
import type { TodoItem } from "@tumble-code/types"
import type { TaskHistoryStore } from "../task-persistence"
import { SubagentRegistry } from "./SubagentRegistry"
import { panelRegistry } from "./panelRegistry"
import { BackgroundSubagents } from "./BackgroundSubagents"
import { PendingEditOperations, type PendingEditOperation } from "./PendingEditOperations"
import {
	ProviderStateBuilder,
	type ProviderState,
	type TaskHistoryInclusion,
	type WebviewStatePush,
} from "./ProviderStateBuilder"
import { WebviewStatePusher } from "./WebviewStatePusher"
import { TaskSlot } from "./TaskSlot"
import { DelegationService } from "./DelegationService"
import { CloudProfileSync } from "./CloudProfileSync"
import { ModeProfileBinding } from "./ModeProfileBinding"
import { forwardTaskEvents, type TaskEventForwardingHost } from "./taskEventForwarding"
import { WebviewHostBinder } from "./WebviewHostBinder"
import { TaskHistoryGateway } from "./TaskHistoryGateway"
import { TelemetryPropertiesSource } from "./TelemetryPropertiesSource"
import { ModeProfileQueries } from "./ModeProfileQueries"
import { BackgroundTaskRunner } from "./BackgroundTaskRunner"
import { CodeIndexStatusBridge } from "./CodeIndexStatusBridge"
import { fetchAndPostMarketplaceData } from "./marketplaceData"
import { TaskSessionController, type TaskSessionHost } from "./TaskSessionController"
import { CONTROL_REQUEST_TIMEOUT_MS } from "../../api/providers/utils/timeout-config"

// Unit specs invoke several session methods directly on plain stand-in objects
// via `ClineProvider.prototype.*.call(standIn)` without running the constructor.
function sessionController(provider: ClineProvider): TaskSessionController {
	return (
		(provider as unknown as { taskSessions?: TaskSessionController }).taskSessions ??
		new TaskSessionController(provider as unknown as TaskSessionHost)
	)
}

/** The task events after which a task may have started or stopped working, or begun to wait for the user. */
const RUNNING_TASK_EVENTS = [
	TumbleCodeEventName.TaskStarted,
	TumbleCodeEventName.TaskActive,
	TumbleCodeEventName.TaskInteractive,
	TumbleCodeEventName.TaskIdle,
	TumbleCodeEventName.TaskResumable,
	TumbleCodeEventName.TaskCompleted,
	TumbleCodeEventName.TaskAborted,
	TumbleCodeEventName.TaskFocused,
	TumbleCodeEventName.TaskUnfocused,
] as const

/** Coalesces a burst of shared-setting writes (an import, a multi-key save) into one push. */
const SHARED_SETTINGS_PUSH_DELAY_MS = 50

/**
 * https://github.com/microsoft/vscode-webview-ui-toolkit-samples/blob/main/default/weather-webview/src/providers/WeatherViewProvider.ts
 * https://github.com/KumarVariable/vscode-extension-sidebar-html/blob/master/src/customSidebarViewProvider.ts
 */

export class ClineProvider
	extends EventEmitter<TaskProviderEvents>
	implements vscode.WebviewViewProvider, TelemetryPropertiesProvider, TaskProviderLike
{
	// Used in package.json as the view's id. This value cannot be changed due
	// to how VSCode caches views based on their id, and updating the id would
	// break existing instances of the extension.
	public static readonly sideBarId = `${Package.name}.SidebarProvider`
	public static readonly tabPanelId = `${Package.name}.TabPanelProvider`
	private disposables: vscode.Disposable[] = []
	private readonly webviewBinder: WebviewHostBinder
	private view?: vscode.WebviewView | vscode.WebviewPanel
	// The single foreground task slot (S1 extracted from ClineProvider, which
	// D7 had already reduced to a slot: every production path removed the
	// current task before adding another). Background tasks (memory writers,
	// parallel subagents) never occupy it.
	private readonly taskSlot: TaskSlot
	// Live summaries + tail subscriptions for the UI-visible subset of
	// backgroundTasks (parallel subagents). Memory writers never register.
	// The `currentTaskIdProvider` stamps `sourceTaskId` on every
	// `subagentsUpdated` push so the webview can scope updates by
	// `currentTaskId` (defense-in-depth against late terminal updates from a
	// just-abandoned task leaking into the new task's panel).
	public readonly subagentRegistry = new SubagentRegistry(
		(message) => {
			this.postMessageToWebview(message).catch((error) =>
				logger.debug(`[ClineProvider] subagentsUpdated not posted: ${String(error)}`),
			)
		},
		() => this.getCurrentTask()?.taskId,
	)
	// The running parallel subagents of every parent task and the results
	// the parent model has not read yet (wait_for_subagents), plus the slot
	// pool that caps how many subagents run at once in this provider.
	public readonly backgroundSubagents = new BackgroundSubagents({
		getLiveTaskInstance: (taskId) => this.getLiveTaskInstance(taskId),
	})
	private readonly codeIndexBridge: CodeIndexStatusBridge
	private _workspaceTracker?: WorkspaceTracker // workSpaceTracker read-only for access outside this class
	protected mcpHub?: McpHub // Change from private to protected
	private readonly mcpServerChangeListeners = new Set<() => void>()
	private mcpHubChangeSubscription?: { dispose(): void }
	protected skillsManager?: SkillsManager
	private marketplaceManager: MarketplaceManager
	private taskCreationCallback: (task: Task) => void
	private taskEventListeners: WeakMap<Task, Array<() => void>> = new WeakMap()
	private currentWorkspacePath: string | undefined
	private _disposed = false

	/**
	 * Refreshes this webview when another panel writes a shared setting (see
	 * {@link onSharedSettingsChanged}). Set in the constructor, disposed with
	 * the provider.
	 */
	private readonly sharedSettingsSubscription: { dispose(): void }
	private sharedSettingsPushTimer?: ReturnType<typeof setTimeout>

	/**
	 * Mode-to-profile binding and profile activation (CORE-R6 c), including
	 * the CLI's per-mode provider settings.
	 */
	private readonly modeProfiles: ModeProfileBinding
	/**
	 * The read-side mode and profile queries (R3-12 cluster 3): mode list,
	 * current mode/profile, profile entries and profile delete. See
	 * {@link ModeProfileQueries}.
	 */
	private readonly modeProfileQueries: ModeProfileQueries
	/**
	 * The task-history gateway (CORE-R6 a): the shared TaskHistoryStore
	 * handle, echo suppression, the storage-error banner and the history
	 * operations.
	 */
	private readonly taskHistory: TaskHistoryGateway
	/**
	 * Chat-message edits waiting for the user to confirm a checkpoint
	 * restore, keyed by operation ID (R3-12 cluster 1; the mechanics live
	 * in {@link PendingEditOperations}). Written by
	 * {@link setPendingEditOperation} (from checkpointRestoreHandler) and
	 * consumed when the restore finishes; each entry clears itself after
	 * {@link PendingEditOperations}' 30 s timeout.
	 */
	private readonly pendingEdits = new PendingEditOperations()

	/**
	 * Monotonically increasing sequence number for clineMessages state pushes.
	 * Used by the frontend to reject stale state that arrives out-of-order.
	 * Stamped in getStateToPostToWebview at the moment clineMessages is read, so the
	 * number follows the age of the snapshot even when overlapping builds finish
	 * (and are posted) in a different order.
	 */
	private clineMessagesSeq = 0

	/**
	 * The `runningTasks` map the view was last sent, by a state push or a
	 * `runningTasksUpdated`, so a task event (in any panel) posts the map to
	 * this view only when it changed.
	 */
	private runningTasksInView: Record<string, RunningTaskStatus> = {}

	/** Builds getState() and the webview state (CORE-R1). */
	private readonly stateBuilder: ProviderStateBuilder

	/**
	 * The `postStateToWebview*` family, the `messageAdded`/`messageUpdated`
	 * fast paths and the per-webview bookkeeping they need (S1; was inline in
	 * ClineProvider). See {@link WebviewStatePusher}.
	 */
	private readonly statePusher: WebviewStatePusher

	/**
	 * Task creation, history rehydration, switching, reattachment, stop and
	 * resume orchestration (`cancelTask` stays on `ClineProvider`).
	 */
	private readonly taskSessions: TaskSessionController

	/** The parent/child delegation state machine (CORE-R2). */
	private readonly delegation: DelegationService

	/** Keeps local provider profiles in step with the cloud organization (CORE-R6 b). */
	private readonly cloudProfileSync: CloudProfileSync

	/**
	 * The telemetry-properties cluster (R3-12 cluster 2): app/cloud/task/git
	 * facts for every telemetry event. See {@link TelemetryPropertiesSource}.
	 */
	private readonly telemetryProperties: TelemetryPropertiesSource

	/**
	 * Headless background tasks: memory writers and parallel subagents
	 * (CORE-R6 d). Kept OUT of the current-task slot so `getCurrentTask()`
	 * and the webview stay bound to the foreground task. Public: the
	 * fan-out tool, TaskLifecycle and Task start, await and report
	 * background work through it directly.
	 */
	public readonly backgroundTaskRunner: BackgroundTaskRunner

	public isViewLaunched = false
	public settingsImportedAt?: number
	public readonly latestAnnouncementId = "apr-2026-v3.53.0-community-handoff-gpt55-opus47" // v3.53.0 Community handoff, GPT-5.5, Claude Opus 4.7, checkpoint navigation
	public readonly providerSettingsManager: ProviderSettingsManager
	public readonly customModesManager: CustomModesManager

	constructor(
		readonly context: vscode.ExtensionContext,
		private readonly outputChannel: vscode.OutputChannel,
		private readonly renderContext: "sidebar" | "editor" = "sidebar",
		public readonly contextProxy: ContextProxy,
	) {
		super()
		this.currentWorkspacePath = getWorkspacePath()

		panelRegistry.add(this)

		this.webviewBinder = new WebviewHostBinder({
			extensionUri: contextProxy.extensionUri,
			globalStorageFsPath: contextProxy.globalStorageUri.fsPath,
			extensionMode: contextProxy.extensionMode,
			title: "Tumble Code",
			hmrLogTag: "ClineProvider:Vite",
			getOpenRouterBaseUrl: async () => (await this.getState()).apiConfiguration.openRouterBaseUrl,
			getCurrentTask: () => this.getCurrentTask(),
			onActivated: () => panelRegistry.markActivated(this),
			onDidBecomeVisible: () => void this.postMessageToWebview({ type: "action", action: "didBecomeVisible" }),
			onHmrDevServerMissing: () => vscode.window.showErrorMessage(t("common:errors.hmr_not_running")),
			onDisposeTab: () => this.dispose(),
			onDisposeSidebar: () => this.codeIndexBridge.reset(),
			registerGlobalDisposable: (disposable) => this.disposables.push(disposable),
		})

		this.codeIndexBridge = new CodeIndexStatusBridge({
			context,
			hasView: () => !!this.view,
			registerViewDisposable: (disposable) => this.webviewBinder.registerDisposable(disposable),
			postMessage: (message) => this.postMessageToWebview(message),
		})

		// Closures, not `this`: they reach private members and pick up
		// methods that tests replace on the instance after construction.
		const isViewLaunched = () => this.isViewLaunched
		const isDisposed = () => this._disposed
		const getCwd = () => this.cwd
		this.taskSlot = new TaskSlot({
			getState: () => this.getState(),
			performPreparationTasks: (task) => this.performPreparationTasks(task),
			removeTaskEventListeners: (task) => this.removeTaskEventListeners(task),
			detachDelegatedParent: (parentTaskId, childTaskId) => this.delegation.detach(parentTaskId, childTaskId),
			onDetachedTaskCompleted: () => void this.postMessageToWebview({ type: "taskCompletedOffScreen" }),
		})
		this.taskSessions = new TaskSessionController(this as unknown as TaskSessionHost)
		this.statePusher = new WebviewStatePusher({
			getStateToPostToWebview: async (options) => {
				const state = await this.getStateToPostToWebview({
					includeTaskHistory: options?.includeTaskHistory ?? true,
					incremental: options?.incremental,
				})
				// Every state the pusher builds is posted: note its map as the one the view holds.
				this.runningTasksInView = state.runningTasks!
				return state
			},
			postMessageToWebview: (message) => this.postMessageToWebview(message),
			getCurrentTask: () => this.getCurrentTask(),
			hasView: () => !!this.view,
		})
		this.taskHistory = new TaskHistoryGateway({
			get isViewLaunched() {
				return isViewLaunched()
			},
			get isDisposed() {
				return isDisposed()
			},
			get cwd() {
				return getCwd()
			},
			contextProxy,
			postMessageToWebview: (message) => this.postMessageToWebview(message),
			postStateToWebview: () => this.postStateToWebview(),
			postStateToWebviewWithoutClineMessages: () => this.postStateToWebviewWithoutClineMessages(),
			getCurrentTask: () => this.getCurrentTask(),
			clearCurrentTask: () => this.clearCurrentTask(),
			destroyDetachedTasks: (taskIds) => this.taskSlot.destroyDetached(taskIds),
			abortBackgroundTasks: (taskIds) => this.backgroundTaskRunner.abortTasks(taskIds),
		})
		this.stateBuilder = new ProviderStateBuilder({
			contextProxy,
			getCustomModes: () => this.customModesManager.getCustomModes(),
			getCwd: () => this.cwd,
			getMcpServers: () => this.mcpHub?.getAllServers() ?? [],
			isApiConfigLockedAcrossModes: () => this.context.workspaceState.get("lockApiConfigAcrossModes", false),
			getModeApiConfigs: () => this.providerSettingsManager.getModeConfigs(),
			getState: () => this.getState(),
			getTaskHistoryStore: () => this.getTaskHistoryStore(),
			getCurrentTask: () => this.getCurrentTask(),
			nextClineMessagesSeq: () => ++this.clineMessagesSeq,
			listSubagents: () => this.subagentRegistry.list(),
			getMemoryActivity: () => this.backgroundTaskRunner.memoryActivity,
			getRunningTasks: () => panelRegistry.runningTasks(),
			getWebview: () => this.getWebview(),
			getExtensionVersion: () => this.context.extension?.packageJSON?.version ?? "",
			getStorageErrorMessage: () => this.taskHistory.storageErrorMessage,
			getSettingsImportedAt: () => this.settingsImportedAt,
			getHasOpenedModeSelector: () => this.getGlobalState("hasOpenedModeSelector"),
			latestAnnouncementId: this.latestAnnouncementId,
			renderContext: this.renderContext,
		})
		this.delegation = new DelegationService({
			get isViewLaunched() {
				return isViewLaunched()
			},
			contextProxy,
			taskHistoryOrigin: this.taskHistory.origin,
			getTaskHistoryStore: () => this.getTaskHistoryStore(),
			getHistoryItem: (id) => this.getHistoryItem(id),
			updateTaskHistory: (item) => this.updateTaskHistory(item),
			postMessageToWebview: (message) => this.postMessageToWebview(message),
			getCurrentTask: () => this.getCurrentTask(),
			getCurrentTaskStack: () => this.getCurrentTaskStack(),
			clearCurrentTask: (options) => this.clearCurrentTask(options),
			createTask: (text, images, parentTask, options) => this.createTask(text, images, parentTask, options),
			createTaskWithHistoryItem: (item, options) => this.createTaskWithHistoryItem(item, options),
			handleModeSwitch: (mode) => this.handleModeSwitch(mode),
			getLiveTaskInstance: (taskId) => this.getLiveTaskInstance(taskId),
			destroyDetachedTasks: (taskIds, options) => this.taskSlot.destroyDetached(taskIds, options),
			createDetachedChildTask: (text, parentTask, mode, options) =>
				this.createDetachedChildTask(text, parentTask, mode, options),
			createDetachedTaskFromHistory: (item) => this.createDetachedTaskFromHistory(item),
			emit: (event, ...args) => this.untypedEmitter.emit(event, ...args),
			showAllowListViolation: (error) => this.showAllowListViolation(error),
		})
		const getProviderSettingsManager = () => this.providerSettingsManager
		this.modeProfiles = new ModeProfileBinding({
			contextProxy,
			get providerSettingsManager() {
				return getProviderSettingsManager()
			},
			isApiConfigLockedAcrossModes: () => this.context.workspaceState.get("lockApiConfigAcrossModes", false),
			getCustomModes: () => this.customModesManager.getCustomModes(),
			getState: () => this.getState(),
			updateGlobalState: (key, value) => this.updateGlobalState(key, value),
			getGlobalState: (key) => this.getGlobalState(key),
			getCurrentTask: () => this.getCurrentTask(),
			getTaskHistoryStore: () => this.getTaskHistoryStore(),
			updateTaskHistory: (item) => this.updateTaskHistory(item),
			activateProviderProfile: (...args) => this.activateProviderProfile(...args),
			postStateToWebview: () => this.postStateToWebview(),
			emitModeChanged: (mode) => this.emit(TumbleCodeEventName.ModeChanged, mode),
			emitProviderProfileChanged: (profile) => this.emit(TumbleCodeEventName.ProviderProfileChanged, profile),
			clearStorageError: () => this.taskHistory.clearStorageError(),
			reportStorageError: (error) => this.taskHistory.reportStorageError("ProviderProfile", error),
		})
		this.modeProfileQueries = new ModeProfileQueries({
			getCustomModes: () => this.customModesManager.getCustomModes(),
			getState: () => this.getState(),
			setValues: (values) => this.setValues(values),
			contextProxy,
			postStateToWebview: () => this.postStateToWebview(),
		})

		void this.updateGlobalState("codebaseIndexModels", EMBEDDING_MODEL_PROFILES).catch((error) => {
			if (!this._disposed) {
				logger.error(
					`Failed to update codebaseIndexModels: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		})

		// Acquire a shared, ref-counted TaskHistoryStore for this storage
		// path. Multiple ClineProvider instances (sidebar + editor tab,
		// multiple windows on the same storage) share one watcher/timer set;
		// the final dispose tears them down. Distinct storage paths or
		// contexts get distinct stores. Path aliases that canonicalize to the
		// same path (trailing separator, `.`/`..` segments, mixed separators)
		// collapse to one store.
		//
		// Eager init stays, but a failure is no longer permanent:
		// TaskHistoryGateway.acquire clears the remembered promise on failure
		// so the next getTaskHistoryStore() retries, and it reports the
		// failure as a persistent storage error (see TaskHistoryGateway.reportStorageError).
		void this.taskHistory.acquire().catch(() => {
			// Already reported by TaskHistoryGateway.acquire; the eager init
			// must not surface as an unhandled rejection.
		})

		// Not registered with the telemetry service here: activation registers the
		// sidebar provider, which lives as long as the extension. An editor tab
		// that registered itself replaced the sidebar and, once the closed tab
		// was garbage-collected (clients hold a WeakRef), left every event
		// without app properties, so the cloud client dropped all of them.

		this._workspaceTracker = new WorkspaceTracker(this)

		this.providerSettingsManager = new ProviderSettingsManager(this.context)
		this.cloudProfileSync = new CloudProfileSync({
			contextProxy,
			get providerSettingsManager() {
				return getProviderSettingsManager()
			},
			activateProviderProfile: (args) => this.activateProviderProfile(args),
			postStateToWebviewWithoutClineMessages: () => this.postStateToWebviewWithoutClineMessages(),
		})
		this.telemetryProperties = new TelemetryPropertiesSource({
			getState: () => this.getState(),
			getCurrentTask: () => this.getCurrentTask(),
			subagentParentOf: (taskId) => this.backgroundTaskRunner.subagentParentOf(taskId),
			getTaskHistoryStore: () => this.getTaskHistoryStore(),
			get extensionPackageJSON() {
				return context.extension?.packageJSON
			},
		})
		const getTaskCreationCallback = () => this.taskCreationCallback
		this.backgroundTaskRunner = new BackgroundTaskRunner({
			provider: this,
			subagentRegistry: this.subagentRegistry,
			get taskCreationCallback() {
				return getTaskCreationCallback()
			},
			getState: () => this.getState(),
			getApiConfigurationForMode: (mode) => this.getApiConfigurationForMode(mode),
			getMemoryWriterApiConfigId: () => this.getValue("memoryWriterApiConfigId"),
			getProfile: (params) => this.providerSettingsManager.getProfile(params),
			getAutoDreamConfig: () => ({
				enabled: this.getValue("autoDreamEnabled") ?? SETTINGS_DEFAULTS.autoDreamEnabled,
				minHours: this.getValue("autoDreamMinHours") ?? SETTINGS_DEFAULTS.autoDreamMinHours,
				minSessions: this.getValue("autoDreamMinSessions") ?? SETTINGS_DEFAULTS.autoDreamMinSessions,
			}),
			getTaskHistory: () => this.taskHistory.readTaskHistory(),
			postMessageToWebview: (message) => this.postMessageToWebview(message),
		})
		// A parent whose turn ended (idle or resumable ask) gets the subagent
		// results that arrived meanwhile as a queued message, which wakes it.
		this.on(TumbleCodeEventName.TaskIdle, (taskId) => this.backgroundSubagents.deliverIfIdle(taskId))
		this.on(TumbleCodeEventName.TaskResumable, (taskId) => this.backgroundSubagents.deliverIfIdle(taskId))

		this.customModesManager = new CustomModesManager(this.context, async () => {
			await this.postStateToWebviewWithoutClineMessages()
		})

		// Initialize MCP Hub through the singleton manager
		McpServerManager.getInstance(this)
			.then((hub) => {
				if (this._disposed) {
					return
				}
				this.mcpHub = hub
				this.mcpHub.registerClient(this)
				this.mcpHubChangeSubscription?.dispose()
				this.mcpHubChangeSubscription = hub.onDidChangeServers?.(() => this.emitMcpServersChanged())
				this.emitMcpServersChanged()
			})
			.catch((error) => {
				logger.error(`Failed to initialize MCP Hub: ${error}`)
			})

		// Initialize Skills Manager for skill discovery
		this.skillsManager = new SkillsManager(this)
		this.skillsManager.initialize().catch((error) => {
			logger.error(`Failed to initialize Skills Manager: ${error}`)
		})

		this.marketplaceManager = new MarketplaceManager(this.context, this.customModesManager, this.skillsManager)

		// Forward <most> task events to the provider (the table lives in
		// taskEventForwarding.ts, CORE-R6 f). We do something fairly similar
		// for the IPC-based API.
		const getSubagentRegistry = () => this.subagentRegistry
		const forwardingHost: TaskEventForwardingHost = {
			emit: (event, ...args) => this.untypedEmitter.emit(event, ...args),
			get subagentRegistry() {
				return getSubagentRegistry()
			},
			rehydrateAfterStreamingFailure: (task) => this.rehydrateAfterStreamingFailure(task as Task),
		}
		this.taskCreationCallback = (instance: Task) => {
			this.emit(TumbleCodeEventName.TaskCreated, instance)

			// Store the cleanup functions for later removal.
			this.taskEventListeners.set(instance, forwardTaskEvents(instance, forwardingHost))
		}

		// The history rows show which tasks work. Each of these events can
		// change that, for the foreground task and for a detached one (it
		// keeps its forwarded listeners). Every panel of the window shows the
		// tasks of all panels, so every panel is told. Deferred to a
		// microtask: the slot emits TaskUnfocused before it moves a working
		// task to the detached set (TaskSlot.clear), and a detached task
		// leaves the set only in its own TaskIdle/TaskAborted listener, which
		// runs after this one.
		for (const event of RUNNING_TASK_EVENTS) {
			this.on(event, () => queueMicrotask(() => panelRegistry.postRunningTasks()))
		}

		// Initialize Roo Code Cloud profile sync. When CloudService is not
		// ready yet, extension activation calls
		// initializeCloudProfileSyncWhenReady() again once it is.
		if (CloudService.hasInstance()) {
			void this.initializeCloudProfileSyncWhenReady()
		} else {
			logger.info("CloudService not ready, deferring cloud profile sync")
		}

		this.sharedSettingsSubscription = contextProxy.onDidChangeValues(() => this.onSharedSettingsChanged())
	}

	/**
	 * A setting changed in the ContextProxy this provider shares with the
	 * other open panels (the sidebar and every editor tab). The code that wrote
	 * it refreshes only its own webview, so this webview is pushed the new
	 * state too; without it a switch here kept the old value, and a click sent
	 * the inverse of that stale value. Only when another live provider uses the
	 * same proxy: a lone panel is already refreshed by the writer.
	 */
	private onSharedSettingsChanged(): void {
		if (this._disposed || !this.view || this.sharedSettingsPushTimer) {
			return
		}

		if (!panelRegistry.sharesContextProxy(this)) {
			return
		}

		this.sharedSettingsPushTimer = setTimeout(() => {
			this.sharedSettingsPushTimer = undefined

			if (this._disposed) {
				return
			}

			this.postStateToWebviewWithoutClineMessages().catch((error) =>
				logger.debug(`[ClineProvider] shared settings push failed: ${String(error)}`),
			)
		}, SHARED_SETTINGS_PUSH_DELAY_MS)
	}

	/**
	 * Reveals the extension's Output channel. Used by the webview's
	 * StorageErrorBanner so the user can inspect the log entries behind a
	 * reported storage failure (crucial in Remote SSH windows where storage
	 * lives on the server).
	 */
	public showOutputChannel(): void {
		this.outputChannel.show(true)
	}

	/** The shared TaskHistoryStore, acquired on demand (see {@link TaskHistoryGateway.getStore}). */
	private getTaskHistoryStore(): Promise<TaskHistoryStore> {
		return this.taskHistory.getStore()
	}

	/**
	 * Override EventEmitter's on method to match TaskProviderLike interface
	 */
	override on<K extends keyof TaskProviderEvents>(
		event: K,
		listener: (...args: TaskProviderEvents[K]) => void | Promise<void>,
	): this {
		// The base method through its untyped signature (see untypedEmitter);
		// `this.untypedEmitter.on` would dispatch back to this override.
		EventEmitter.prototype.on.call(this, event, listener)
		return this
	}

	/**
	 * Override EventEmitter's off method to match TaskProviderLike interface
	 */
	override off<K extends keyof TaskProviderEvents>(
		event: K,
		listener: (...args: TaskProviderEvents[K]) => void | Promise<void>,
	): this {
		EventEmitter.prototype.off.call(this, event, listener)
		return this
	}

	/**
	 * This provider as a plain EventEmitter, without the per-event argument
	 * types. Node's `EventEmitter<T>` computes its parameter types with a
	 * conditional type that TypeScript cannot resolve for a generic event key
	 * `K`, so methods that forward a `K` and its arguments go through this
	 * view. Same object, same listeners: only the static type differs.
	 */
	private get untypedEmitter(): EventEmitter {
		return this
	}

	/**
	 * After a task's abort has been forwarded: rehydrate it from history, but
	 * only on a genuine streaming failure of a foreground task. User-initiated
	 * cancels are handled by cancelTask(); background tasks (memory writers,
	 * subagents) are never on the stack and must not rehydrate as a
	 * foreground task. Never throws.
	 */
	private async rehydrateAfterStreamingFailure(instance: Task): Promise<void> {
		try {
			if (instance.abortReason === "streaming_failed" && !instance.isBackground) {
				// Defensive safeguard: if another path already replaced this instance, skip
				const current = this.getCurrentTask()
				if (current && current.instanceId !== instance.instanceId) {
					logger.debug(
						`[onTaskAborted] Skipping rehydrate: current instance ${current.instanceId} != aborted ${instance.instanceId}`,
					)
					return
				}

				const historyItem = await this.getHistoryItem(instance.taskId)
				const parentTask = instance.parentTask
				await this.createTaskWithHistoryItem({ ...historyItem, parentTask })
			}
		} catch (error) {
			this.showAllowListViolation(error)
			logger.error(
				`[onTaskAborted] Failed to rehydrate after streaming failure: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}
	}

	/**
	 * Initialize cloud profile synchronization: sync now if signed in, and
	 * (re)subscribe to settings updates. Idempotent, never throws. Called from
	 * the constructor when CloudService already exists and again by extension
	 * activation once CloudService has been initialized.
	 * See {@link CloudProfileSync.initializeWhenReady}.
	 */
	public initializeCloudProfileSyncWhenReady(): Promise<void> {
		return this.cloudProfileSync.initializeWhenReady()
	}

	// Installs a Task instance as THE current (foreground) task, marking the
	// start of a new task. Callers enforce the single-open invariant: every
	// production path first removes the previous task (or replaces it
	// in-place via createTaskWithHistoryItem's rehydrate branch).
	// (Was `addClineToStack`; the slot mechanics live in TaskSlot.)
	async setCurrentTask(task: Task) {
		await this.taskSlot.set(task)
		// Report the slot occupant to the store's live-task gate (P7) so its
		// folder keeps a watcher for the lifetime of the task. Same-id
		// rehydrates are a no-op inside the gateway.
		this.taskHistory.setLiveTaskId(task.taskId)
	}

	async performPreparationTasks(cline: Task) {
		// Some providers (LM Studio) must load the model to report its context
		// size; we do it now since we're starting a task with that model selected.
		const providerEntry = getRuntimeProviderEntry(cline.apiConfiguration?.apiProvider)
		if (cline.apiConfiguration && providerEntry?.capabilities.needsModelPreload && providerEntry.preloadModel) {
			try {
				await providerEntry.preloadModel(cline.apiConfiguration)
			} catch (error) {
				logger.error(`Failed to load full model details for ${cline.apiConfiguration.apiProvider}: ${error}`)
				vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error))
			}
		}
	}

	/**
	 * True once `dispose()` has started. Read by `TaskLifecycle.drainAbort`:
	 * an abandoned abort drains in-flight memory writers only during dispose
	 * (shutdown), never when the user merely navigates away from a task.
	 */
	get isDisposed(): boolean {
		return this._disposed
	}

	// Removes the current task instance: destroys it, or with `keepRunning`
	// detaches it while it still works (see TaskSlot.clear). Resuming a parent
	// is NOT done here: it happens by rehydrating the parent from history
	// (createTaskWithHistoryItem / delegation complete).
	// (Was `removeClineFromStack`; the slot mechanics live in TaskSlot.)
	async clearCurrentTask(options?: { skipDelegationRepair?: boolean; keepRunning?: boolean }) {
		await this.taskSlot.clear(options)
		// Slot is empty: drop the live-task mark so the store can demote the
		// watcher when the task's file ages out (P7).
		this.taskHistory.setLiveTaskId(undefined)
	}

	/**
	 * Takes the current task off screen because the user opened something
	 * else (another task, a new task, the home screen). In the chat panel a
	 * task that still works keeps running detached; the CLI shows one task
	 * and has no way back to a detached one, so there it stops as before.
	 */
	async leaveCurrentTask(): Promise<void> {
		await this.clearCurrentTask({ keepRunning: !readCliRuntimeEnv(process.env).isCliRuntime })
	}

	/**
	 * Posts a message that belongs to the chat view of task `taskId` (a
	 * checkpoint, context condensing) only while that task is on screen, so a
	 * task working off screen never drives the view of another task.
	 */
	public async postMessageForTask(taskId: string, message: ExtensionMessage): Promise<void> {
		if (this.getCurrentTask()?.taskId === taskId) {
			await this.postMessageToWebview(message)
		}
	}

	/** Every task this panel holds: the slot's tasks plus the live parallel subagents. */
	public ownLiveTasks(): Task[] {
		return [...this.taskSlot.liveTasks(), ...this.backgroundTaskRunner.liveSubagents()]
	}

	/** The working tasks of this panel: the slot's tasks plus the live parallel subagents. */
	public ownRunningTasks(): Record<string, RunningTaskStatus> {
		return this.taskSlot.getRunningTasks(this.backgroundTaskRunner.liveSubagents())
	}

	/** Posts `runningTasksUpdated` when `runningTasks` differs from what the view holds. */
	public async postRunningTasksIfChanged(runningTasks: Record<string, RunningTaskStatus>): Promise<void> {
		const known = this.runningTasksInView
		const keys = Object.keys(runningTasks)
		if (keys.length === Object.keys(known).length && keys.every((id) => runningTasks[id] === known[id])) {
			return
		}
		this.runningTasksInView = runningTasks
		await this.postMessageToWebview({ type: "runningTasksUpdated", runningTasks })
	}

	/**
	 * Runs (and removes) the provider's task-event listener cleanups for
	 * `task`. Shared by the slot's set/clear/replace paths.
	 */
	private removeTaskEventListeners(task: Task): void {
		const cleanupFunctions = this.taskEventListeners.get(task)

		if (cleanupFunctions) {
			cleanupFunctions.forEach((cleanup) => cleanup())
			this.taskEventListeners.delete(task)
		}
	}

	public getCurrentTaskStack(): string[] {
		return this.taskSlot.getTaskIds()
	}

	// Pending Edit Operations Management (the mechanics live in
	// PendingEditOperations; the public surface here delegates one-to-one so
	// checkpointRestoreHandler and the tests are unchanged).

	/** See {@link PendingEditOperations.set}. */
	public setPendingEditOperation(
		operationId: string,
		editData: Omit<PendingEditOperation, "timeoutId" | "createdAt">,
	): void {
		this.pendingEdits.set(operationId, editData)
	}

	/** See {@link PendingEditOperations.clearAll}. */
	private clearAllPendingEditOperations(): void {
		this.pendingEdits.clearAll()
	}

	async dispose() {
		if (this._disposed) {
			return
		}

		this._disposed = true
		logger.info("Disposing ClineProvider...")

		// The other panels stop showing this panel's tasks, which are stopped below.
		panelRegistry.postRunningTasks()

		this.sharedSettingsSubscription.dispose()
		clearTimeout(this.sharedSettingsPushTimer)
		this.sharedSettingsPushTimer = undefined

		// Clear the current task (if any) and stop the detached ones.
		if (this.taskSlot.current) {
			await this.clearCurrentTask()
		}
		await this.taskSlot.destroyDetached()
		await this.backgroundTaskRunner.dispose()

		logger.debug("Cleared all tasks")

		// Clear all pending edit operations to prevent memory leaks
		this.clearAllPendingEditOperations()
		logger.debug("Cleared pending operations")

		if (this.view && "dispose" in this.view) {
			this.view.dispose()
			logger.debug("Disposed webview")
		}

		this.webviewBinder.clearResources()

		// Clean up cloud service event listener
		this.cloudProfileSync.dispose()

		for (const disposable of this.disposables.splice(0).reverse()) {
			disposable.dispose()
		}

		this._workspaceTracker?.dispose()
		this._workspaceTracker = undefined
		this.mcpHubChangeSubscription?.dispose()
		this.mcpHubChangeSubscription = undefined
		this.mcpServerChangeListeners.clear()
		await this.mcpHub?.unregisterClient(this)
		this.mcpHub = undefined
		await this.skillsManager?.dispose()
		this.skillsManager = undefined
		this.marketplaceManager?.cleanup()
		this.customModesManager?.dispose()
		// Unsubscribe and release the shared store handle. The final
		// consumer's release disposes the underlying watcher/timers.
		this.taskHistory.dispose()
		logger.debug("Disposed all disposables")
		panelRegistry.remove(this)

		// Clean up any event listeners attached to this provider
		this.removeAllListeners()
	}

	/** The webview this provider renders into: the sidebar view or an editor tab panel. */
	public get panelView(): vscode.WebviewView | vscode.WebviewPanel | undefined {
		return this.view
	}

	/**
	 * Brings this panel to the front. An editor tab is revealed in the group
	 * it is in (its group is locked, revealing it in the active group would
	 * move it out and leave that group empty); the sidebar view is focused,
	 * which also resolves it when it was never shown.
	 */
	public async revealView(): Promise<void> {
		const view = this.view
		if (view && "onDidChangeViewState" in view) {
			if (!view.active) {
				view.reveal(undefined, false)
			}
		} else if (this.renderContext === "sidebar") {
			await vscode.commands.executeCommand(`${ClineProvider.sideBarId}.focus`)
		}
	}

	async resolveWebviewView(webviewView: vscode.WebviewView | vscode.WebviewPanel) {
		this.view = webviewView
		// A new webview starts without the task history or any message, and has
		// not declared what it accepts yet.
		this.forgetWebviewTaskHistory()
		this.setWebviewAcceptsMessageAdded(false)
		panelRegistry.markActivated(this)

		// Hydrate the Terminal integration's process-wide settings from global state.
		this.getState()
			.then((state) => {
				if (this._disposed) {
					return
				}
				for (const [key, setValue] of Object.entries(TERMINAL_SETTERS)) {
					setValue(state[key as keyof ProviderState])
				}
				Terminal.setTerminalProfile(state.terminalProfile)
			})
			.catch((error) => {
				if (!this._disposed) {
					logger.error(
						`Failed to hydrate terminal settings: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			})

		await this.webviewBinder.bind(webviewView, {
			onWebviewReady: () => {
				this.setWebviewMessageListener(webviewView.webview)
				this.updateCodeIndexStatusSubscription()
				this.webviewBinder.registerDisposable(
					vscode.window.onDidChangeActiveTextEditor(() => {
						this.updateCodeIndexStatusSubscription()
					}),
				)
			},
		})

		// If the extension is starting a new session, clear previous task state.
		// But don't clear if there's already an active task (e.g., resumed via IPC/bridge).
		const currentTask = this.getCurrentTask()
		if (!currentTask || currentTask.abandoned || currentTask.abort) {
			await this.clearCurrentTask()
		}
	}

	public async createTaskWithHistoryItem(
		historyItem: HistoryItem & { parentTask?: Task },
		options?: { startTask?: boolean },
	) {
		return sessionController(this).createTaskWithHistoryItem(historyItem, options)
	}

	private newTaskFromHistory(
		historyItem: HistoryItem & { parentTask?: Task },
		settings: Pick<ProviderState, "enableCheckpoints" | "checkpointTimeout"> & {
			profileOptions: ReturnType<typeof import("./profileTaskOptions").profileTaskOptions>
		},
		startTask: boolean,
	): Task {
		return sessionController(this).newTaskFromHistory(historyItem, settings, startTask)
	}

	private async createDetachedTaskFromHistory(historyItem: HistoryItem): Promise<Task> {
		return sessionController(this).createDetachedTaskFromHistory(historyItem)
	}

	public async postMessageToWebview(message: ExtensionMessage) {
		if (this._disposed) {
			return
		}

		try {
			if (this.view) {
				perfCounters.recordWebviewPost(message)
			}
			await this.view?.webview.postMessage(message)
		} catch {
			// View disposed, drop message silently
		}
	}

	/**
	 * Sets up an event listener to listen for messages passed from the webview context and
	 * executes code based on the message that is received.
	 *
	 * @param webview A reference to the extension webview
	 */
	private setWebviewMessageListener(webview: vscode.Webview) {
		const onReceiveMessage = async (message: WebviewMessage) =>
			webviewMessageHandler(this, message, this.marketplaceManager)

		const messageDisposable = webview.onDidReceiveMessage(onReceiveMessage)
		this.webviewBinder.registerDisposable(messageDisposable)
	}

	/** See {@link ModeProfileBinding.startCliSession}. */
	public async startCliSession(mode: string, override: ProviderSettings | undefined) {
		await this.modeProfiles.startCliSession(mode, override)
	}

	/**
	 * Handle switching to a new mode, including updating the associated API configuration
	 * @param newMode The mode to switch to
	 */
	public async handleModeSwitch(newMode: Mode) {
		await this.modeProfiles.handleModeSwitch(newMode)
	}

	// Provider Profile Management (reads + delete live in ModeProfileQueries;
	// the write side — activation/upsert — in ModeProfileBinding).

	/** See {@link ModeProfileQueries.getProviderProfileEntries}. */
	getProviderProfileEntries(): ProviderSettingsEntry[] {
		return this.modeProfileQueries.getProviderProfileEntries()
	}

	/** See {@link ModeProfileQueries.getProviderProfileEntry}. */
	getProviderProfileEntry(name: string): ProviderSettingsEntry | undefined {
		return this.modeProfileQueries.getProviderProfileEntry(name)
	}

	/** See {@link ModeProfileBinding.upsertProviderProfile}. */
	async upsertProviderProfile(
		name: string,
		providerSettings: ProviderSettings,
		activate: boolean = true,
	): Promise<string | undefined> {
		return this.modeProfiles.upsertProviderProfile(name, providerSettings, activate)
	}

	/** See {@link ModeProfileQueries.deleteProviderProfile}. */
	async deleteProviderProfile(profileToDelete: ProviderSettingsEntry) {
		await this.modeProfileQueries.deleteProviderProfile(profileToDelete)
	}

	/** See {@link ModeProfileBinding.activateProviderProfile}. */
	async activateProviderProfile(
		args: { name: string } | { id: string },
		options?: { persistModeConfig?: boolean; persistTaskHistory?: boolean },
	) {
		await this.modeProfiles.activateProviderProfile(args, options)
	}

	async updateCustomInstructions(instructions?: string) {
		// User may be clearing the field.
		await this.updateGlobalState("customInstructions", instructions || undefined)
		await this.postStateToWebview()
	}

	// MCP

	async ensureSettingsDirectoryExists(): Promise<string> {
		const { getSettingsDirectoryPath } = await import("../../utils/storage")
		const globalStoragePath = this.contextProxy.globalStorageUri.fsPath
		return getSettingsDirectoryPath(globalStoragePath)
	}

	// OpenRouter

	/** Opens OpenRouter's sign-in page for a sign-in this window can complete (openRouterSignIn.ts). */
	async startOpenRouterSignIn() {
		const callbackUrl = `${vscode.env.uriScheme || "vscode"}://${Package.publisher}.${Package.name}/openrouter`
		await vscode.env.openExternal(vscode.Uri.parse(startOpenRouterSignIn(callbackUrl)))
	}

	async handleOpenRouterCallback(code: string) {
		const { apiConfiguration, currentApiConfigName = SETTINGS_DEFAULTS.currentApiConfigName } =
			await this.getState()

		let apiKey: string | undefined

		try {
			apiKey = await completeOpenRouterSignIn(
				code,
				apiConfiguration.openRouterBaseUrl || "https://openrouter.ai/api/v1",
				(url, body) => axios.post(url, body, { timeout: CONTROL_REQUEST_TIMEOUT_MS }),
			)
		} catch (error) {
			logger.error(
				`Error exchanging code for API key: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
			)

			throw error
		}

		if (!apiKey) {
			logger.warn("[ClineProvider] Ignored an OpenRouter sign-in callback: no sign-in was started in this window")
			return
		}

		const newConfiguration: ProviderSettings = {
			...apiConfiguration,
			apiProvider: "openrouter",
			openRouterApiKey: apiKey,
			openRouterModelId: apiConfiguration?.openRouterModelId || openRouterDefaultModelId,
		}

		await this.upsertProviderProfile(currentApiConfigName, newConfiguration)
	}

	// Task history

	/**
	 * Looks up a task's history item without touching its conversation
	 * file. Use this unless you need the API conversation or its file paths
	 * (then use {@link getTaskWithId}). Throws "Task not found" like it.
	 */
	getHistoryItem(id: string): Promise<HistoryItem> {
		return this.taskHistory.getHistoryItem(id)
	}

	getTaskWithId(id: string): ReturnType<TaskHistoryGateway["getTaskWithId"]> {
		return this.taskHistory.getTaskWithId(id)
	}

	getTaskWithAggregatedCosts(taskId: string): ReturnType<TaskHistoryGateway["getTaskWithAggregatedCosts"]> {
		return this.taskHistory.getTaskWithAggregatedCosts(taskId)
	}

	async showTaskWithId(id: string): Promise<void> {
		return sessionController(this).showTaskWithId(id)
	}

	exportTaskWithId(id: string): Promise<void> {
		return this.taskHistory.exportTaskWithId(id)
	}

	/* Condenses a task's message history to use fewer tokens. */
	async condenseTaskContext(taskId: string) {
		const current = this.getCurrentTask()
		const task = current?.taskId === taskId ? current : undefined
		if (!task) {
			// Task gone: still dismiss the spinner so the UI doesn't hang.
			await this.postMessageToWebview({ type: "condenseTaskContextResponse", text: taskId })
			throw new Error(`Task with id ${taskId} not found in stack`)
		}
		// Claim 1: wrap condenseContext in try/finally so the
		// condenseTaskContextResponse (which dismisses the ChatView spinner and
		// re-enables input) is ALWAYS sent, even when condenseContext throws.
		// Without this, an unwrapped throw leaves the spinner hanging forever
		// and the input blocked — the manual condense path has no other
		// finally (unlike manageContextIfNeeded, which has its own).
		try {
			await task.condenseContext()
		} finally {
			await this.postMessageToWebview({ type: "condenseTaskContextResponse", text: taskId })
		}
	}

	/**
	 * Deletes a task from the history with its checkpoints and task folder,
	 * and (by default) its subtasks recursively.
	 */
	deleteTaskWithId(id: string, cascadeSubtasks: boolean = true, options?: { postState?: boolean }): Promise<void> {
		return options
			? this.taskHistory.deleteTaskWithId(id, cascadeSubtasks, options)
			: this.taskHistory.deleteTaskWithId(id, cascadeSubtasks)
	}

	deleteTaskFromState(id: string): Promise<void> {
		return this.taskHistory.deleteTaskFromState(id)
	}

	async refreshWorkspace() {
		this.currentWorkspacePath = getWorkspacePath()
		await this.postStateToWebview()
	}

	// The `postStateToWebview*` family and the messageAdded/messageUpdated
	// fast paths live in WebviewStatePusher (S1); the public surface here
	// delegates one-to-one so external callers (Task*, messageHandlers,
	// extension/api) are unchanged. Behavior, payload shapes and sequence
	// numbering are byte-identical — see WebviewStatePusher for the
	// per-method contracts.

	/**
	 * Pushes the whole state to the view (CORE-R7; see
	 * {@link WebviewStatePusher.postStateToWebview}).
	 */
	async postStateToWebview() {
		await this.statePusher.postStateToWebview()
	}

	/** See {@link WebviewStatePusher.postStateToWebviewWithoutTaskHistory}. */
	async postStateToWebviewWithoutTaskHistory(): Promise<void> {
		await this.statePusher.postStateToWebviewWithoutTaskHistory()
	}

	/** See {@link WebviewStatePusher.postStateToWebviewWithoutClineMessages}. */
	async postStateToWebviewWithoutClineMessages(): Promise<void> {
		await this.statePusher.postStateToWebviewWithoutClineMessages()
	}

	/** See {@link WebviewStatePusher.postClineMessageAdded}. */
	async postClineMessageAdded(
		task: { readonly taskId: string; readonly clineMessages: ClineMessage[] },
		message: ClineMessage,
	): Promise<boolean> {
		return this.statePusher.postClineMessageAdded(task, message)
	}

	/** See {@link WebviewStatePusher.postEditedClineMessage}. */
	async postEditedClineMessage(
		task: { readonly taskId: string; readonly clineMessages: ClineMessage[] },
		message: ClineMessage,
	): Promise<void> {
		await this.statePusher.postEditedClineMessage(task, message)
	}

	/** See {@link WebviewStatePusher.setWebviewAcceptsMessageAdded}. */
	setWebviewAcceptsMessageAdded(accepts: boolean): void {
		this.statePusher.setWebviewAcceptsMessageAdded(accepts)
	}

	/**
	 * Fetches marketplace data on demand to avoid blocking main state updates.
	 * Both fetches carry their own fallback payload, so the webview always
	 * receives a marketplaceData message even when the marketplace is
	 * unreachable.
	 */
	async fetchMarketplaceData() {
		await fetchAndPostMarketplaceData(this.marketplaceManager, (message) => this.postMessageToWebview(message))
	}

	getStateToPostToWebview(options?: { includeTaskHistory?: boolean; incremental?: boolean }): Promise<ExtensionState>
	getStateToPostToWebview(options: {
		includeTaskHistory: TaskHistoryInclusion
		incremental?: boolean
	}): Promise<WebviewStatePush>
	getStateToPostToWebview(
		options: { includeTaskHistory?: TaskHistoryInclusion; incremental?: boolean } = {},
	): Promise<WebviewStatePush> {
		return this.stateBuilder.getStateToPostToWebview(
			options as { includeTaskHistory: TaskHistoryInclusion; incremental?: boolean },
		)
	}

	public getWebview(): vscode.Webview | undefined {
		return this.view?.webview
	}

	/**
	 * The view may hold no history (a webview was just resolved, or it
	 * reported that it launched): its next full push carries the whole one.
	 */
	forgetWebviewTaskHistory(): void {
		this.stateBuilder.forgetViewTaskHistory()
	}

	/**
	 * The settings accessor of the extension host: every setting with its
	 * default applied (see SETTINGS_DEFAULTS in @tumble-code/types) plus the
	 * cloud facts. Built by {@link ProviderStateBuilder}.
	 */
	getState(): Promise<ProviderState> {
		return this.stateBuilder.getState()
	}

	/**
	 * Upserts a task in the history (with this provider's origin, so the
	 * store's echo is suppressed) and by default pushes the stored item to
	 * the webview. See {@link TaskHistoryGateway.updateTaskHistory}.
	 */
	updateTaskHistory(item: HistoryItem, options: { broadcast?: boolean } = {}): Promise<void> {
		return this.taskHistory.updateTaskHistory(item, options)
	}

	/** Pins or unpins a task in the task lists. See {@link TaskHistoryGateway.setTaskPinned}. */
	setTaskPinned(taskId: string, pinned: boolean): Promise<void> {
		return this.taskHistory.setTaskPinned(taskId, pinned)
	}

	/**
	 * Sends the whole history (sorted, filtered) as one `taskHistoryUpdated`
	 * message instead of the full state.
	 */
	public broadcastTaskHistoryUpdate(history?: HistoryItem[]): Promise<void> {
		return this.taskHistory.broadcastTaskHistoryUpdate(history)
	}

	/** All history items from the store, newest first. */
	public getTaskHistory(): Promise<HistoryItem[]> {
		return this.taskHistory.getTaskHistory()
	}

	// ContextProxy

	private async updateGlobalState<K extends keyof GlobalState>(key: K, value: GlobalState[K]) {
		await this.contextProxy.setValue(key, value)
	}

	private getGlobalState<K extends keyof GlobalState>(key: K) {
		return this.contextProxy.getValue(key)
	}

	public async setValue<K extends keyof TumbleCodeSettings>(key: K, value: TumbleCodeSettings[K]) {
		await this.contextProxy.setValue(key, value)
	}

	public getValue<K extends keyof TumbleCodeSettings>(key: K) {
		return this.contextProxy.getValue(key)
	}

	public getValues() {
		return this.contextProxy.getValues()
	}

	public async setValues(values: TumbleCodeSettings) {
		await this.contextProxy.setValues(values)
	}

	// dev

	async resetState() {
		const answer = await vscode.window.showInformationMessage(
			t("common:confirmation.reset_state"),
			{ modal: true },
			t("common:answers.yes"),
		)

		if (answer !== t("common:answers.yes")) {
			return
		}

		// Log out from cloud if authenticated
		if (CloudService.hasInstance()) {
			try {
				await CloudService.instance.logout()
			} catch (error) {
				logger.warn(
					`Failed to logout from cloud during reset: ${error instanceof Error ? error.message : String(error)}`,
				)
				// Continue with reset even if logout fails
			}
		}

		await this.contextProxy.resetAllState()
		await this.providerSettingsManager.resetAllConfigs()
		await this.customModesManager.resetCustomModes()
		await this.clearCurrentTask()
		await this.postStateToWebview()
		await this.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
	}

	// getters

	public get workspaceTracker(): WorkspaceTracker | undefined {
		return this._workspaceTracker
	}

	get viewLaunched() {
		return this.isViewLaunched
	}

	get messages() {
		return this.getCurrentTask()?.clineMessages || []
	}

	public getMcpHub(): McpHub | undefined {
		return this.mcpHub
	}

	/** Subscribes to MCP hub readiness and subsequent server config changes. */
	public onDidChangeMcpServers(listener: () => void): vscode.Disposable {
		this.mcpServerChangeListeners.add(listener)
		return {
			dispose: () => {
				this.mcpServerChangeListeners.delete(listener)
			},
		}
	}

	private emitMcpServersChanged(): void {
		for (const listener of this.mcpServerChangeListeners) {
			try {
				listener()
			} catch (error) {
				logger.debug(`[ClineProvider] MCP server change listener failed: ${String(error)}`)
			}
		}
	}

	public getSkillsManager(): SkillsManager | undefined {
		return this.skillsManager
	}

	public getMarketplaceManager(): MarketplaceManager {
		return this.marketplaceManager
	}

	/**
	 * Gets the CodeIndexManager for the current active workspace
	 * @returns CodeIndexManager instance for the current workspace or the default one
	 */
	public getCurrentWorkspaceCodeIndexManager(): CodeIndexManager | undefined {
		return this.codeIndexBridge.getManager()
	}

	/**
	 * Updates the code index status subscription to listen to the current workspace manager
	 */
	private updateCodeIndexStatusSubscription(): void {
		this.codeIndexBridge.refresh()
	}

	/**
	 * TaskProviderLike, TelemetryPropertiesProvider
	 */

	public getCurrentTask(): Task | undefined {
		return this.taskSlot.current
	}

	// When initializing a new task, (not from history but from a tool command
	// new_task) there is no need to remove the previous task since the new
	// task is a subtask of the previous one, and when it finishes it is removed
	// from the stack and the caller is resumed in this way we can have a chain
	// of tasks, each one being a sub task of the previous one until the main
	// task is finished.
	public async createTask(
		text?: string,
		images?: string[],
		parentTask?: Task,
		options: CreateTaskOptions = {},
		configuration: TumbleCodeSettings = {},
	): Promise<Task> {
		return sessionController(this).createTask(text, images, parentTask, options, configuration)
	}

	private async createDetachedChildTask(
		text: string,
		parentTask: Task,
		mode: string,
		options: CreateTaskOptions,
	): Promise<Task> {
		return sessionController(this).createDetachedChildTask(text, parentTask, mode, options)
	}

	/** Look up a live headless background task (parallel subagent) by id. */
	public getBackgroundTask(taskId: string): Task | undefined {
		return this.backgroundTaskRunner.getBackgroundTask(taskId)
	}

	/**
	 * Find the CURRENT live instance of a task by id on the foreground stack
	 * (top-down). Used by a detached fan-out to deliver its report to the
	 * rehydrated instance of its parent — the original instance that launched
	 * the fan-out may have been abandoned by a task switch or in-place
	 * rehydrate while the children kept running.
	 */
	public getLiveTaskInstance(taskId: string): Task | undefined {
		return this.taskSlot.findLiveInstance(taskId)
	}

	/**
	 * Any live task of this panel by id: the foreground task, a detached one
	 * or a parallel subagent. The remote-control bridge addresses tasks by id,
	 * and with tasks running in parallel "the current task" is only one of them.
	 */
	public findLiveTask(taskId: string): Task | undefined {
		return this.taskSlot.findLiveInstance(taskId) ?? this.getBackgroundTask(taskId)
	}

	public async stopTask(taskId: string): Promise<boolean> {
		return sessionController(this).stopTask(taskId)
	}

	public async resumeStoppedTask(
		taskId: string,
		message?: { text: string; images?: string[] },
		timeoutMs = 10_000,
	): Promise<boolean> {
		return sessionController(this).resumeStoppedTask(taskId, message, timeoutMs)
	}

	/** Cancels one live parallel subagent (its row's Stop, or the bridge). */
	public cancelSubagent(taskId: string): void {
		const subagentTask = this.getBackgroundTask(taskId)
		if (!subagentTask) {
			return
		}
		// Mark cancelled BEFORE aborting: first-terminal-wins in the registry
		// keeps the row "cancelled" when the TaskAborted listener races in with
		// its generic "failed".
		this.subagentRegistry.markTerminal(subagentTask.taskId, "cancelled")
		subagentTask
			.abortTask()
			.catch((error) => logger.debug(`[subagents] cancel: abortTask failed: ${String(error)}`))
	}

	/**
	 * Absolute path of the extension global storage directory (the parent of
	 * `tasks/<id>/`). Exposed so `run_parallel_tasks` can resolve its
	 * `subagents.json` sidecar path without importing storage helpers
	 * directly (keeps the tool's provider surface narrow and testable).
	 */
	public get globalStoragePath(): string {
		return this.contextProxy.globalStorageUri.fsPath
	}

	/**
	 * Atomically read a task's `HistoryItem`, apply `updater`, and write it
	 * back. Thin wrapper over `TaskHistoryStore.atomicReadAndUpdate` exposed
	 * so `run_parallel_tasks` can record `parallelChildIds` on the parent
	 * without importing the store directly. Throws if the store is missing
	 * the task; callers (the tool) wrap this in best-effort error handling.
	 */
	public atomicReadAndUpdateHistoryItem(
		taskId: string,
		updater: (current: HistoryItem) => HistoryItem,
	): Promise<HistoryItem> {
		return this.taskHistory.atomicReadAndUpdateHistoryItem(taskId, updater)
	}

	/**
	 * Resolve the API profile pinned to `mode` for a mode-scoped subagent;
	 * undefined means "use the current profile". See
	 * {@link ModeProfileBinding.getApiConfigurationForMode}.
	 */
	public async getApiConfigurationForMode(
		mode: string,
	): Promise<{ apiConfiguration: ProviderSettings; name: string } | undefined> {
		return this.modeProfiles.getApiConfigurationForMode(mode)
	}

	/** See {@link ModeProfileBinding.findImageCapableModes}. */
	public async findImageCapableModes(): Promise<ImageCapableMode[]> {
		return this.modeProfiles.findImageCapableModes()
	}

	public async cancelTask(): Promise<void> {
		const task = this.getCurrentTask()

		if (!task) {
			return
		}

		logger.info(`[cancelTask] cancelling task ${task.taskId}.${task.instanceId}`)

		let historyItem: HistoryItem | undefined
		try {
			historyItem = await this.getHistoryItem(task.taskId)
		} catch (error) {
			// During task startup there is a short window where currentTask exists
			// but task history has not been persisted yet. Cancelling should still
			// abort safely; we just skip post-cancel rehydration in that case.
			if (error instanceof Error && error.message === "Task not found") {
				logger.warn(`[cancelTask] task history missing for ${task.taskId}; skipping rehydrate`)
			} else {
				throw error
			}
		}

		// Preserve the parent task information for the history item.
		// `let` because a delegated-parent detach below may clear it.
		let parentTask = task.parentTask

		// Mark this as a user-initiated cancellation so provider-only rehydration can occur
		task.abortReason = "user_cancelled"

		// Capture the current instance to detect if rehydrate already occurred elsewhere
		const originalInstanceId = task.instanceId

		// Immediately cancel the underlying HTTP request if one is in progress
		// This ensures the stream fails quickly rather than waiting for network timeout
		// Pass destroyClient=true to sever all HTTP connections and force client recreation.
		// This is essential for local models that may continue inference even after abort.
		task.cancelCurrentRequest(true)

		// Begin abort (non-blocking) — the abort runs concurrently while we
		// do a bounded wait for streaming to stop.  We do NOT set `abandoned`
		// before the wait: setting it prematurely would mark the task as
		// abandoned while the abort is still progressing, which can clobber a
		// to-be-successful cleanup.  Instead `abandoned` is set AFTER the
		// bounded wait concludes, regardless of whether the abort finished.
		task.abortTask()

		await pWaitFor(
			() =>
				this.getCurrentTask()! === undefined ||
				this.getCurrentTask()!.isStreaming === false ||
				this.getCurrentTask()!.didFinishAbortingStream ||
				// If only the first chunk is processed, then there's no
				// need to wait for graceful abort (closes edits, browser,
				// etc).
				this.getCurrentTask()!.isWaitingForFirstChunk,
			{
				timeout: 3_000,
			},
		).catch(() => {
			// The abort is still in progress (e.g. slow stream cleanup,
			// memory-writer drain on a non-user-cancel path).  This is NOT
			// a failure — the abort was initiated and will complete in the
			// background.  We log a warning instead of an error so the
			// task is not spuriously marked as failed.
			logger.warn("[cancelTask] abort still in progress after 3s bound, continuing")
		})

		// Mark the original instance as abandoned NOW — after the bounded
		// wait, so it never clobbers a still-progressing abort.  The abort
		// itself was already started above; `abandoned` just prevents
		// residual activity from the old instance after rehydrate.
		task.abandoned = true

		// Defensive safeguard: if current instance already changed, skip rehydrate
		const current = this.getCurrentTask()
		if (current && current.instanceId !== originalInstanceId) {
			logger.debug(
				`[cancelTask] Skipping rehydrate: current instance ${current.instanceId} != original ${originalInstanceId}`,
			)
			return
		}

		if (!historyItem) {
			return
		}

		// If this is a delegated subtask, detach its parent so the parent does not
		// stay stuck in "delegated" awaiting a child that the user just cancelled.
		if (task.parentTaskId) {
			const outcome = await this.delegation.detachOnCancel(task.taskId, task.parentTaskId, historyItem)
			historyItem = outcome.childHistory
			if (outcome.dropLineage) {
				parentTask = undefined
			}
		}

		// Clears task again, so we need to abortTask manually above.
		try {
			await this.createTaskWithHistoryItem({ ...historyItem, parentTask })
		} catch (error) {
			// The task's profile is no longer allowed: it stays on screen,
			// stopped, and the user learns why it cannot be resumed.
			if (!this.showAllowListViolation(error)) {
				throw error
			}
			logger.warn(`[cancelTask] Not rehydrating ${task.taskId}: ${(error as Error).message}`)
		}
	}

	/**
	 * Shows an organization allow-list rejection to the user. For callers of
	 * `createTaskWithHistoryItem` whose own error path would not reach the
	 * user. Returns whether `error` was such a rejection.
	 */
	private showAllowListViolation(error: unknown): boolean {
		if (!(error instanceof OrganizationAllowListViolationError)) {
			return false
		}
		vscode.window.showErrorMessage(error.message)
		return true
	}

	// Clear the current task without treating it as a subtask.
	// This is used when the user cancels a task that is not a subtask.
	public async clearTask(): Promise<void> {
		const current = this.taskSlot.current
		if (current) {
			logger.info(`[clearTask] clearing task ${current.taskId}.${current.instanceId}`)
		}
		await this.switchAwayFromCurrentTask()
	}

	private async switchAwayFromCurrentTask(): Promise<void> {
		return sessionController(this).switchAwayFromCurrentTask()
	}

	private async reattachTask(task: Task, historyItem: HistoryItem): Promise<void> {
		return sessionController(this).reattachTask(task, historyItem)
	}

	public resumeTask(taskId: string): void {
		// Use the existing showTaskWithId method which handles both current and
		// historical tasks.
		this.showTaskWithId(taskId).catch((error) => {
			logger.error(`Failed to resume task ${taskId}: ${error instanceof Error ? error.message : String(error)}`)
		})
	}

	// Modes and provider profiles (the queries live in ModeProfileQueries;
	// TaskProviderLike pins these members on the provider, so the surface
	// here delegates one-to-one).

	/** See {@link ModeProfileQueries.getModes}. */
	public async getModes(): Promise<{ slug: string; name: string }[]> {
		return this.modeProfileQueries.getModes()
	}

	/** See {@link ModeProfileQueries.getMode}. */
	public async getMode(): Promise<string> {
		return this.modeProfileQueries.getMode()
	}

	/** See {@link ModeProfileQueries.setMode}. */
	public async setMode(mode: string): Promise<void> {
		await this.modeProfileQueries.setMode(mode)
	}

	/** See {@link ModeProfileQueries.getProviderProfiles}. */
	public async getProviderProfiles(): Promise<{ name: string; provider?: string }[]> {
		return this.modeProfileQueries.getProviderProfiles()
	}

	/** See {@link ModeProfileQueries.getProviderProfile}. */
	public async getProviderProfile(): Promise<string> {
		return this.modeProfileQueries.getProviderProfile()
	}

	/** Activates a profile by name (see {@link ModeProfileBinding.activateProviderProfile}). */
	public async setProviderProfile(name: string): Promise<void> {
		await this.activateProviderProfile({ name })
	}

	// Telemetry (the property assembly lives in TelemetryPropertiesSource;
	// TaskProviderLike and TelemetryPropertiesProvider pin these members on
	// the provider, so the surface here delegates one-to-one).

	/** See {@link TelemetryPropertiesSource.getAppProperties}. */
	public get appProperties(): StaticAppProperties {
		return this.telemetryProperties.getAppProperties()
	}

	/** See {@link TelemetryPropertiesSource.getGitPropertiesIfComputed}. */
	public get gitProperties(): GitProperties | undefined {
		return this.telemetryProperties.getGitPropertiesIfComputed()
	}

	/** See {@link TelemetryPropertiesSource.getTelemetryProperties}. */
	public async getTelemetryProperties(taskId?: string): Promise<TelemetryProperties> {
		return this.telemetryProperties.getTelemetryProperties(taskId)
	}

	public get cwd() {
		return this.currentWorkspacePath || getWorkspacePath()
	}

	/**
	 * Worktree root sent with backfill uploads so the cloud web view can attribute
	 * an offline task to its project. Implements TelemetryPropertiesProvider; kept
	 * out of the per-event telemetry properties to avoid leaking an absolute path
	 * into every event.
	 */
	public getTelemetryWorkspacePath(): string | undefined {
		return this.cwd || undefined
	}

	/**
	 * Current git branch and commit SHA of the workspace, read directly from
	 * `.git` without spawning git. Sent opportunistically on backfill uploads.
	 */
	public async getTelemetryGitContext(): Promise<{ gitBranch?: string; gitCommit?: string }> {
		const root = this.cwd
		if (!root) {
			return {}
		}
		const { getCurrentGitBranchAndCommit } = await import("../../utils/git")
		return getCurrentGitBranchAndCommit(root)
	}

	/**
	 * Delegate the current (parent) task to a new child task and open the
	 * child. See {@link DelegationService.delegate}.
	 */
	public async delegateParentAndOpenChild(params: {
		parentTaskId: string
		message: string
		initialTodos: TodoItem[]
		mode: string
	}): Promise<Task> {
		return this.delegation.delegate(params)
	}

	/**
	 * Re-attach a detached parent to its resumed child when all evidence
	 * holds; never throws. See {@link DelegationService.reattach}.
	 */
	public async tryReattachDelegatedParent(parentTaskId: string, childTaskId: string): Promise<boolean> {
		return this.delegation.reattach(parentTaskId, childTaskId)
	}

	/**
	 * Hand a completed child's result back to its parent and reopen the
	 * parent. See {@link DelegationService.complete}.
	 */
	public async reopenParentFromDelegation(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
		notes: string
	}): Promise<boolean> {
		return this.delegation.complete(params)
	}
}
