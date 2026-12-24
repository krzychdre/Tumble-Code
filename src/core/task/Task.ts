import * as fs from "fs/promises"
import * as path from "path"
import * as vscode from "vscode"
import os from "os"
import crypto from "crypto"
import { v7 as uuidv7 } from "uuid"
import EventEmitter from "events"

import { AskIgnoredError } from "./AskIgnoredError"

import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"
import debounce from "lodash.debounce"
import delay from "delay"
import pWaitFor from "p-wait-for"
import { Package } from "../../shared/package"
import { formatToolInvocation } from "../tools/helpers/toolResultFormatting"

import {
	type TaskLike,
	type TaskMetadata,
	type TaskEvents,
	type ProviderSettings,
	type TokenUsage,
	type ToolUsage,
	type ToolName,
	type ContextCondense,
	type ContextTruncation,
	type ClineMessage,
	type ClineSay,
	type ClineAsk,
	type ToolProgressStatus,
	type HistoryItem,
	type CreateTaskOptions,
	type ModelInfo,
	type ClineApiReqCancelReason,
	type ClineApiReqInfo,
	TumbleCodeEventName,
	TelemetryEventName,
	TaskStatus,
	TodoItem,
	getApiProtocol,
	getModelId,
	isRetiredProvider,
	isIdleAsk,
	isInteractiveAsk,
	isResumableAsk,
	QueuedMessage,
	DEFAULT_CONSECUTIVE_MISTAKE_LIMIT,
	SETTINGS_DEFAULTS,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	DEFAULT_ENABLE_CHECKPOINTS,
	MAX_CHECKPOINT_TIMEOUT_SECONDS,
	MIN_CHECKPOINT_TIMEOUT_SECONDS,
	ConsecutiveMistakeError,
	MAX_MCP_TOOLS_THRESHOLD,
	type ToolParamName,
	toolParamNames,
	isCompactProfile,
	ARTIFACT_SPILL_DEFAULTS,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"
import { CloudService } from "@tumble-code/cloud"

// api
import { ApiHandler, ApiHandlerCreateMessageMetadata, buildApiHandler } from "../../api"
import { BackgroundModelHandler } from "../../api/BackgroundModelHandler"
import { MemoryCoordinator } from "../memory/memoryTaskIntegration"
import { isAutoMemoryEnabled } from "../memory/paths"
import { ApiStream, GroundingSource } from "../../api/transform/stream"

// shared
import {
	findLastIndex,
	getModelMaxOutputTokens,
	consolidateApiRequests,
	consolidateCommands,
} from "@tumble-code/core/browser"
import { t } from "../../i18n"
import type { ClineAskResponse } from "@tumble-code/types"
import { defaultModeSlug, getModeBySlug } from "../../shared/modes"
import { DiffStrategy, type ToolUse } from "../../shared/tools"

// services
import { McpHub } from "../../services/mcp/McpHub"
import { McpServerManager } from "../../services/mcp/McpServerManager"
import { ShadowCheckpointService } from "../../services/checkpoints"

// integrations
import { DiffViewProvider } from "../../integrations/editor/DiffViewProvider"
import { findToolName } from "../../integrations/misc/export-markdown"
import { RooTerminalProcess } from "../../integrations/terminal/types"

// utils
import { getWorkspacePath } from "../../utils/path"
import { sanitizeToolUseId } from "../../utils/tool-id"
import { logger } from "../../utils/logging"

// prompts
import { formatResponse } from "../prompts/responses"
import { SYSTEM_PROMPT } from "../prompts/system"
import { buildNativeToolsArrayWithRestrictions } from "./build-tools"

// core modules
import { ArtifactStore } from "../artifacts/ArtifactStore"
import { applyCompactToolResultCap, applyToolResultSpill, type ToolResultSpillContext } from "../artifacts/spillPolicy"
import { ToolRepetitionDetector } from "../tools/ToolRepetitionDetector"
import type { TaskToolStreamState } from "../tools/toolStreamState"
import { restoreTodoListForTask } from "../tools/UpdateTodoListTool"
import { FileContextTracker } from "../context-tracking/FileContextTracker"
import { RooIgnoreController } from "../ignore/RooIgnoreController"
import { type ProtectionScope, RooProtectedController } from "../protect/RooProtectedController"
import { type AssistantMessageContent, presentAssistantMessage } from "../assistant-message"
import { NativeToolCallParser } from "../assistant-message/NativeToolCallParser"
import { ClineProvider } from "../webview/ClineProvider"
import { MultiSearchReplaceDiffStrategy } from "../diff/strategies/multi-search-replace"
import {
	type ApiMessage,
	readApiMessages,
	saveApiMessages,
	readTaskMessages,
	saveTaskMessages,
	taskMetadata,
} from "../task-persistence"
import { getEnvironmentDetails } from "../environment/getEnvironmentDetails"
import { checkContextWindowExceededError } from "../context/context-management/context-error-handling"
import {
	type CheckpointDiffOptions,
	type CheckpointRestoreOptions,
	getCheckpointService,
	checkpointSave,
	checkpointRestore,
	checkpointDiff,
} from "../checkpoints"
import { processUserContentMentions } from "../mentions/processUserContentMentions"
import { getMessagesSinceLastSummary, getEffectiveApiHistory } from "../condense"
import { MessageQueueService } from "../message-queue/MessageQueueService"
import { AutoApprovalHandler, checkAutoApproval } from "../auto-approval"
import { MessageManager } from "../message-manager"
import { validateAndFixToolResultIds } from "./validateToolResultIds"
import { mergeConsecutiveApiMessages } from "./mergeConsecutiveApiMessages"
import { TaskMessageLog } from "./TaskMessageLog"
import { childReportNotes, lastSayText } from "./childReport"
import { TaskAskSay } from "./TaskAskSay"
import { TaskStreamProcessor } from "./TaskStreamProcessor"
import { TaskTokenTracking } from "./TaskTokenTracking"
import { TaskContextManager, FORCED_CONTEXT_REDUCTION_PERCENT, MAX_CONTEXT_WINDOW_RETRIES } from "./TaskContextManager"
import { TaskLifecycle } from "./TaskLifecycle"
import { TaskSubtasks } from "./TaskSubtasks"
import { TaskApiLoop } from "./TaskApiLoop"
import { type UpdateApiReqMsgFn, type AbortStreamFn, type TokenSnapshot } from "./StreamProcessorTypes"
import { noteToolFailure } from "../diagnostics/ErrorReporter"
import { flushExchanges } from "../dataset/ExchangeRecorder"

export interface TaskOptions extends CreateTaskOptions {
	provider: ClineProvider
	apiConfiguration: ProviderSettings
	enableCheckpoints?: boolean
	checkpointTimeout?: number
	consecutiveMistakeLimit?: number
	task?: string
	images?: string[]
	historyItem?: HistoryItem
	startTask?: boolean
	/** Id of the top task of a delegation chain; the history item's value wins on rehydration. */
	rootTaskId?: string
	parentTask?: Task
	taskNumber?: number
	onCreated?: (task: Task) => void
	initialTodos?: TodoItem[]
	workspacePath?: string
	/** Initial status for the task's history item (e.g., "active" for child tasks) */
	initialStatus?: "active" | "delegated" | "completed"
	/**
	 * Explicit mode slug for this task, bypassing the global current mode. Used by
	 * headless background tasks (e.g. the `memory-writer` sandbox mode) and
	 * parallel subagents so they don't inherit / mutate the foreground mode.
	 */
	taskMode?: string
	/**
	 * Marks this task as a headless background task (a parallel subagent).
	 * Background tasks never occupy the provider's current-task slot, do not
	 * drive the webview, and skip their own memory background-writers.
	 */
	isBackground?: boolean
	/**
	 * Where a parallel subagent sits in the task history, see
	 * {@link TaskHistoryLineage}. The live task keeps no `parentTaskId` (that
	 * would route attempt_completion into new_task delegation) and runs in its
	 * own `workspacePath`, a git worktree of the lineage's `workspace`.
	 */
	historyLineage?: TaskHistoryLineage
	/**
	 * Per-task auto-approval override, checked before the global auto-approval
	 * state. Returns `"approve"` / `"deny"` to resolve an ask without user
	 * interaction, or `undefined` to fall through to normal handling. Lets a
	 * headless task run autonomously without mutating global approval settings.
	 */
	autoApprovalOverride?: AutoApprovalOverride
}

/**
 * The history placement of a parallel subagent: its HistoryItem is written as
 * a subtask of the fan-out parent (`isSubagent: true`) with the parent's
 * workspace, so the history list nests it and counts its cost. `workspace` is
 * the parent's, not the subagent's git worktree: the history list filters by
 * workspace and the worktree may be gone. The subagent's prompt and its
 * missing-file errors name it as the main project directory.
 */
export interface TaskHistoryLineage {
	parentTaskId: string
	rootTaskId: string
	workspace: string
}

/**
 * A per-task auto-approval decision function. Given the ask type, its text, and
 * whether the target is a protected file, returns `"approve"` / `"deny"` to
 * short-circuit, or `undefined` to defer to the normal (global) auto-approval
 * flow. The function may be async; `undefined` falls through to the global flow.
 */
export type AutoApprovalOverride = (
	ask: ClineAsk,
	text?: string,
	isProtected?: boolean,
) => "approve" | "deny" | undefined | Promise<"approve" | "deny" | undefined>

/**
 * Where write protection applies besides the task's cwd: the workspace folders
 * and the home directory (`~/.roo`, `~/.vscode`), and as a whole VS Code's
 * `User` directory, which holds the user settings and every extension's
 * storage (the global MCP settings among them).
 */
function protectionScope(provider: ClineProvider): ProtectionScope {
	const roots = [...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath), os.homedir()]
	const storage = provider.context?.globalStorageUri?.fsPath
	const protectedDirectories =
		storage && path.basename(path.dirname(storage)) === "globalStorage" ? [path.dirname(path.dirname(storage))] : []
	return { roots, protectedDirectories }
}

export class Task extends EventEmitter<TaskEvents> implements TaskLike {
	readonly taskId: string
	readonly rootTaskId?: string
	readonly parentTaskId?: string
	childTaskId?: string
	pendingNewTaskToolCallId?: string

	readonly instanceId: string
	readonly metadata: TaskMetadata

	todoList?: TodoItem[]
	/**
	 * The todo list shown in this task's pending update_todo_list approval
	 * dialog, replaced by the user's edits (webview "updateTodoList" message)
	 * until the approval settles. Kept per task (DEF-C3): parallel subagents
	 * run update_todo_list at the same time as the foreground task.
	 */
	pendingTodoList?: TodoItem[]
	/**
	 * Partial-stream state of this task's tool calls, one entry per tool name.
	 * Tools are singletons shared by all tasks, so they keep this state here
	 * (CORE-R12); read and write it through ../tools/toolStreamState.ts.
	 */
	toolStreamState?: TaskToolStreamState

	readonly parentTask: Task | undefined = undefined
	readonly taskNumber: number
	readonly workspacePath: string

	/**
	 * The mode associated with this task. Persisted across sessions
	 * to maintain user context when reopening tasks from history.
	 *
	 * ## Lifecycle
	 *
	 * ### For new tasks:
	 * 1. Initially `undefined` during construction
	 * 2. Asynchronously initialized from provider state via `initializeTaskMode()`
	 * 3. Falls back to `defaultModeSlug` if provider state is unavailable
	 *
	 * ### For history items:
	 * 1. Immediately set from `historyItem.mode` during construction
	 * 2. Falls back to `defaultModeSlug` if mode is not stored in history
	 *
	 * ## Important
	 * This property should NOT be accessed directly until `taskModeReady` promise resolves.
	 * Use `getTaskMode()` for async access or `taskMode` getter for sync access after initialization.
	 *
	 * @internal Not private only because the core/task helper modules read it through their Access interfaces.
	 * @see {@link getTaskMode} - For safe async access
	 * @see {@link taskMode} - For sync access after initialization
	 * @see {@link waitForModeInitialization} - To ensure initialization is complete
	 */
	_taskMode: string | undefined

	/**
	 * Promise that resolves when the task mode has been initialized.
	 * This ensures async mode initialization completes before the task is used.
	 *
	 * ## Purpose
	 * - Prevents race conditions when accessing task mode
	 * - Ensures provider state is properly loaded before mode-dependent operations
	 * - Provides a synchronization point for async initialization
	 *
	 * ## Resolution timing
	 * - For history items: Resolves immediately (sync initialization)
	 * - For new tasks: Resolves after provider state is fetched (async initialization)
	 *
	 * @internal Not private only because the core/task helper modules read it through their Access interfaces.
	 * @see {@link waitForModeInitialization} - Public method to await this promise
	 */
	taskModeReady: Promise<void>

	/**
	 * The API configuration name (provider profile) associated with this task.
	 * Persisted across sessions to maintain the provider profile when reopening tasks from history.
	 *
	 * ## Lifecycle
	 *
	 * ### For new tasks:
	 * 1. Initially `undefined` during construction
	 * 2. Asynchronously initialized from provider state via `initializeTaskApiConfigName()`
	 * 3. Falls back to "default" if provider state is unavailable
	 *
	 * ### For history items:
	 * 1. Immediately set from `historyItem.apiConfigName` during construction
	 * 2. Falls back to undefined if not stored in history (for backward compatibility)
	 *
	 * ## Important
	 * If you need a non-`undefined` provider profile (e.g., for profile-dependent operations),
	 * wait for `taskApiConfigReady` first (or use `getTaskApiConfigName()`).
	 * The sync `taskApiConfigName` getter may return `undefined` for backward compatibility.
	 *
	 * @internal Not private only because the core/task helper modules read it through their Access interfaces.
	 * @see {@link getTaskApiConfigName} - For safe async access
	 * @see {@link taskApiConfigName} - For sync access after initialization
	 */
	_taskApiConfigName: string | undefined

	/**
	 * Promise that resolves when the task API config name has been initialized.
	 * This ensures async API config name initialization completes before the task is used.
	 *
	 * ## Purpose
	 * - Prevents race conditions when accessing task API config name
	 * - Ensures provider state is properly loaded before profile-dependent operations
	 * - Provides a synchronization point for async initialization
	 *
	 * ## Resolution timing
	 * - For history items: Resolves immediately (sync initialization)
	 * - For new tasks: Resolves after provider state is fetched (async initialization)
	 *
	 * @internal Not private only because the core/task helper modules read it through their Access interfaces.
	 */
	taskApiConfigReady: Promise<void>

	providerRef: WeakRef<ClineProvider>
	readonly globalStoragePath: string
	abort: boolean = false
	currentRequestAbortController?: AbortController
	/**
	 * What the current request's thinking blocks are stored bound to (Claude: a prefix fingerprint,
	 * xAI: the model id), set by the API loop per request; undefined when the model's blocks are
	 * not kept (thinkingHistory.ts).
	 */
	requestThinkingPrefix?: string
	skipPrevResponseIdOnce: boolean = false

	// TaskStatus
	idleAsk?: ClineMessage
	resumableAsk?: ClineMessage
	interactiveAsk?: ClineMessage

	didFinishAbortingStream = false
	abandoned = false
	/**
	 * True while `attempt_completion` waits on its `completion_result` ask,
	 * i.e. the task has finished and the user has not answered yet. The VS
	 * Code chat never answers that ask with "yes" (its "Start New Task"
	 * button clears the task instead), so an abandoned abort in this state is
	 * the accepted end of a completed task and must run the memory writers.
	 * Set and cleared by `AttemptCompletionTool`; consumed by `abortTask`.
	 */
	awaitingCompletionAcceptance = false
	abortReason?: ClineApiReqCancelReason
	/**
	 * Set when a background task ends because its API request failed with a
	 * status that retrying cannot fix (401, 403, 404): one line naming the
	 * status, provider and model. Read by `awaitTaskCompletion` so the parent
	 * of a parallel subagent and the memory-writer log can say why it stopped.
	 */
	apiFailureMessage?: string
	/**
	 * Set when a background task is stopped (see {@link stopBackgroundTask}):
	 * one line saying what it kept doing.
	 */
	stopMessage?: string
	/** A delegated task reached its context limit and was told to hand over (TaskApiLoop.handleSubtaskContextLimit). */
	contextHandoff = false
	isInitialized = false
	isPaused: boolean = false

	/**
	 * True once a terminal lifecycle event (`TaskCompleted` or `TaskAborted`)
	 * has been emitted. Prevents double-emission and lets `dispose()` emit a
	 * final `TaskAborted` when the task is being torn down without a terminal
	 * signal — so waiters like `awaitTaskCompletion` resolve instead of hanging.
	 */
	private terminalEventEmitted = false

	// API
	/**
	 * The profile `api` was built from; see TaskApiConfigurationAccess. Per-profile
	 * flags of this task are read here, e.g. `isCompactProfile(task.apiConfiguration)`.
	 */
	apiConfiguration: ProviderSettings
	api: ApiHandler
	autoApprovalHandler: AutoApprovalHandler

	toolRepetitionDetector: ToolRepetitionDetector
	rooIgnoreController?: RooIgnoreController
	rooProtectedController?: RooProtectedController
	fileContextTracker: FileContextTracker
	terminalProcess?: RooTerminalProcess

	// Editing
	diffViewProvider: DiffViewProvider
	diffStrategy: DiffStrategy = new MultiSearchReplaceDiffStrategy()
	didEditFile: boolean = false

	// LLM Messages & Chat Messages
	apiConversationHistory: ApiMessage[] = []
	clineMessages: ClineMessage[] = []

	// Ask
	askResponse?: ClineAskResponse
	askResponseText?: string
	askResponseImages?: string[]
	public lastMessageTs?: number
	autoApprovalTimeoutRef?: NodeJS.Timeout

	// Tool Use
	private mistakeCount = 0
	/** `consecutiveMistakeCount` when the current turn began; the API loop sets it. */
	mistakesBeforeTurn = 0
	consecutiveMistakeLimit: number
	/**
	 * The mistake limit the repetition detector and the background mistake
	 * check use. A background task has nobody to lift a limit of 0 ("no
	 * limit") for: it keeps the default so a call repeated forever still stops it.
	 */
	readonly effectiveMistakeLimit: number
	consecutiveMistakeCountForApplyDiff: Map<string, number> = new Map()
	consecutiveMistakeCountForEditFile: Map<string, number> = new Map()
	consecutiveNoToolUseCount: number = 0
	consecutiveNoAssistantMessagesCount: number = 0
	/**
	 * Name of the tool whose failure last grew `consecutiveMistakeCount`.
	 * Set by `recordToolError`, cleared when a turn used no tool at all.
	 */
	lastToolErrorName?: string
	// Auto-condense circuit breaker: consecutive futile (errored or non-reducing)
	// condense attempts. Once it reaches MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES the
	// condense step is skipped for the rest of the task; a genuine reduction resets it.
	consecutiveAutoCompactFailures: number = 0
	// Non-destructive microcompaction: tool_use_ids whose results should be cleared,
	// and `reasoning:<ts>` keys (reasoningTrimKey) whose reasoning should be trimmed,
	// at SEND time (content replaced on the outgoing copy only; stored history stays
	// pristine). Transient: recomputed by the context manager on every request that
	// runs context management, so it stays correct across mid-task mode switches.
	microcompactedIds: Set<string> = new Set()
	// Estimated tokens the send-time microcompaction strip removed from the LAST
	// request. The provider then reports that DEFLATED size back to us, but the
	// stored history is still pristine — so the next request's threshold check must
	// add this back or it compares a full history against a stripped measurement and
	// oscillates (compact → looks small → don't compact → looks big → compact ...).
	// Transient, like `microcompactedIds`: recomputed every request that runs
	// context management, so a mid-task switch to a wider-context mode simply lands
	// on 0 instead of carrying a stale correction.
	microcompactStrippedTokens: number = 0
	toolUsage: ToolUsage = {}

	// Checkpoints
	enableCheckpoints: boolean
	checkpointTimeout: number
	checkpointService?: ShadowCheckpointService
	checkpointServiceInitializing = false

	// Memory recall coordinator. Lazily constructed on first access so it
	// picks up the live `api` handler (which may be rebuilt on profile switch)
	// and the current `memoryRecallEnabled` setting. `undefined` when memory or
	// recall is disabled, or when no `completePrompt`-capable handler is present.
	private _memoryCoordinator: MemoryCoordinator | undefined
	public get memoryCoordinator(): MemoryCoordinator | undefined {
		if (this._memoryCoordinator) return this._memoryCoordinator
		// `paths.ts` is the source of truth for the memory enable gate; if
		// memory is off (env or setting), skip constructing the coordinator.
		if (!isAutoMemoryEnabled()) return undefined
		const recallEnabled =
			this.providerRef.deref()?.getValue("memoryRecallEnabled") ?? SETTINGS_DEFAULTS.memoryRecallEnabled
		this._memoryCoordinator = new MemoryCoordinator({
			cwd: this.cwd,
			recallEnabled,
			readFileState: this._memoryReadFileState,
			apiHandler: this.api,
			taskId: this.taskId,
			// Surface "recalling memory…" in the UI while a prefetch runs.
			onActivity: (active) => this.providerRef.deref()?.backgroundTaskRunner.setMemoryActivity("recall", active),
		})
		return this._memoryCoordinator
	}

	// Condense (context-compaction) API handler: the background model wrapped
	// with a fallback to the foreground `this.api`. Lazily resolved on first
	// access via `getCondenseApiHandler()` (async, because profile loading goes
	// through `providerSettingsManager.getProfile`). Invalidated on
	// `updateApiConfiguration` (foreground config changed) and re-keyed by the
	// `autoCondenseContextApiConfigId` value it was built for, so a mid-task
	// change of the setting takes effect on the next resolve even for tasks
	// that never receive `updateApiConfiguration` (paused parents, background
	// subagents). When no `autoCondenseContextApiConfigId` is configured, or the
	// id is stale, or `buildApiHandler` throws, the wrapper is a passthrough to
	// `this.api` — identical to today's behavior.
	private _condenseApiHandler: BackgroundModelHandler | undefined
	// The setting value `_condenseApiHandler` was built for; compared against
	// the live setting on each resolve (cheap sync read from contextProxy).
	private _condenseApiHandlerConfigId: string | undefined
	/**
	 * Sync accessor for the cached condense handler. Returns a passthrough
	 * wrapper (background === undefined) until {@linkcode getCondenseApiHandler}
	 * has resolved the configured profile. Private to force external callers
	 * through the async {@linkcode getCondenseApiHandler} resolver, so a future
	 * sync caller can never silently bypass the configured background model.
	 * Internal (same-class) synchronous references are allowed.
	 */
	private get condenseApiHandler(): ApiHandler {
		if (this._condenseApiHandler) return this._condenseApiHandler
		// Passthrough wrapper — no background configured (yet).
		if (!this._condensePassthrough) {
			this._condensePassthrough = new BackgroundModelHandler({ fallback: this.api })
		}
		return this._condensePassthrough
	}
	private _condensePassthrough: ApiHandler | undefined

	/**
	 * Resolve and cache the condense handler. Reads
	 * `autoCondenseContextApiConfigId` from the provider, loads the profile via
	 * `providerSettingsManager.getProfile`, and builds a background handler with
	 * `buildApiHandler`. Returns a passthrough wrapper (background === undefined)
	 * if no id is configured, the id is stale, or construction throws — never
	 * throws. Subsequent calls return the cached wrapper until
	 * `updateApiConfiguration` invalidates it or the setting's value changes
	 * (the cache is keyed by the config id it was built for, so tasks that
	 * never see `updateApiConfiguration` — paused parents, background
	 * subagents — still pick up a changed setting on their next condense).
	 */
	public async getCondenseApiHandler(): Promise<ApiHandler> {
		const configId = this.providerRef.deref()?.getValue("autoCondenseContextApiConfigId")
		if (this._condenseApiHandler && this._condenseApiHandlerConfigId === configId) {
			return this._condenseApiHandler
		}
		// The setting changed: the old background handler is replaced.
		this._condenseApiHandler?.background?.dispose?.()
		const background = await this.resolveBackgroundCondenseHandler(configId)
		this._condenseApiHandler = new BackgroundModelHandler({
			background,
			fallback: this.api,
			onFallback: ({ error }) => {
				const message = error instanceof Error ? error.message : String(error)
				logger.warn(`[condense] background model failed, falling back to main: ${message}`)
			},
		})
		this._condenseApiHandlerConfigId = configId
		this._condensePassthrough = undefined
		return this._condenseApiHandler
	}

	/**
	 * Sever an in-flight condense request. Called from
	 * `TaskLifecycle.cancelCurrentRequest` (Stop button / abort): the condense
	 * handler's background model is a separate ApiHandler from `this.api`, so
	 * cancelling `this.api` alone leaves a background condense stream running.
	 * Only the background handler needs severing here — the wrapper's fallback
	 * IS `this.api`, which the caller cancels itself.
	 */
	public cancelCondenseRequest(destroyClient = false): void {
		this._condenseApiHandler?.background?.cancelRequest?.(destroyClient)
	}

	/**
	 * Resolve the configured condense background profile into an `ApiHandler`.
	 * Returns `undefined` when no profile is configured, the id is stale, or
	 * `buildApiHandler` throws — never throws. Mirrors
	 * `BackgroundTaskRunner.resolveMemoryWriterApiConfiguration` but returns a handler
	 * (condense is a direct LLM call, not a sub-task).
	 *
	 * Claim 2B defense-in-depth: after building the handler, warn (not block)
	 * when the background model's context window is much smaller than the
	 * foreground's. With the wrapper now reporting the background model for
	 * payload sizing (Claim 2A), a small background window sizes the payload
	 * down correctly — but condense only fires near the foreground window, so
	 * a tiny background model (e.g. 8k) will routinely reject the payload and
	 * fall back to foreground anyway, defeating the cost optimization. The
	 * 400-as-trigger fallback (Claim 2B/5) ensures correctness; this warning
	 * helps the user pick a sensibly-sized background model. Never throws — a
	 * capability read failure just skips the warning.
	 */
	private async resolveBackgroundCondenseHandler(id: string | undefined): Promise<ApiHandler | undefined> {
		const provider = this.providerRef.deref()
		if (!id || !provider) return undefined
		try {
			const { name: _name, ...profile } = await provider.providerSettingsManager.getProfile({ id })
			const handler = buildApiHandler(profile as ProviderSettings)
			// Defense-in-depth capability check (never throws). A background
			// window < 25% of the foreground window will routinely trigger 400
			// context_length_exceeded and fall back — the user should pick a
			// larger background model to actually realize the savings.
			try {
				const bgWindow = handler.getModel().info.contextWindow
				const fgWindow = this.api.getModel().info.contextWindow
				if (typeof bgWindow === "number" && typeof fgWindow === "number" && bgWindow > 0 && fgWindow > 0) {
					if (bgWindow < fgWindow * 0.25) {
						logger.warn(
							`[condense] background profile "${_name ?? id}" has a context window of ${bgWindow} ` +
								`tokens vs the foreground model's ${fgWindow}. Condense fires near the ` +
								`foreground window, so this background model will routinely reject the ` +
								`payload (400) and fall back to the foreground — defeating the cost ` +
								`savings. Consider a background model with a larger context window.`,
						)
					}
				}
			} catch (error) {
				// Capability read failed (e.g. handler doesn't expose getModel
				// cleanly): skip the warning, the 400-as-trigger fallback
				// still ensures correctness.
				logger.debug(`[condense] background profile capability read failed: ${String(error)}`, {
					ctx: "Task",
				})
			}
			return handler
		} catch (error) {
			logger.warn(
				`[condense] failed to load background profile ${id}, falling back to foreground: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
			return undefined
		}
	}
	// Memory dedup cache (Roo has no readFileState primitive; the coordinator
	// owns one purely for surfacing dedup against prior turns).
	private _memoryReadFileState = new Map<
		string,
		{ content: string; timestamp: number; offset?: number; limit?: number }
	>()
	// Monotonic API-loop iteration counter, shared with the lifecycle for the
	// recall consume-once guard.
	public apiLoopIteration = 0

	// Message Queue Service
	public readonly messageQueueService: MessageQueueService
	messageQueueStateChangedHandler: (() => void) | undefined

	// Streaming
	isWaitingForFirstChunk = false
	isStreaming = false
	currentStreamingContentIndex = 0
	currentStreamingDidCheckpoint = false
	// Pre-edit checkpoint started eagerly while a write tool's arguments are
	// still streaming; awaited by checkpointSaveAndMark before the edit lands.
	pendingCheckpointSave: Promise<void> | undefined = undefined
	assistantMessageContent: AssistantMessageContent[] = []
	presentAssistantMessageLocked = false
	presentAssistantMessageHasPendingUpdates = false
	userMessageContent: (Anthropic.TextBlockParam | Anthropic.ImageBlockParam | Anthropic.ToolResultBlockParam)[] = []
	userMessageContentReady = false

	/**
	 * Tool names that the model has materialized via `tools_load` during this
	 * Task's lifetime. They are re-promoted into the active tools array on
	 * subsequent turns.
	 */
	materializedDeferredTools: Set<string> = new Set<string>()

	/**
	 * Snapshot of the deferred tools' full schemas, keyed by canonical name.
	 * Refreshed at the start of each request by `ApiRequestBuilder` so that
	 * `tools_load` can resolve names without re-querying the MCP hub.
	 */
	deferredToolDirectory: Map<string, import("openai").default.Chat.ChatCompletionTool> = new Map()

	/**
	 * Flag indicating whether the assistant message for the current streaming session
	 * has been saved to API conversation history.
	 *
	 * This is critical for parallel tool calling: tools should NOT execute until
	 * the assistant message is saved. Otherwise, if a tool like `new_task` triggers
	 * `flushPendingToolResultsToHistory()`, the user message with tool_results would
	 * appear BEFORE the assistant message with tool_uses, causing API errors.
	 *
	 * Reset to `false` at the start of each API request.
	 * Set to `true` after the assistant message is saved in `recursivelyMakeClineRequests`.
	 */
	assistantMessageSavedToHistory = false

	/**
	 * Context for the tool-result spill policy: the artifact store plus the
	 * inline byte budget. Built lazily by `ensureToolResultSpill` because the
	 * task directory is resolved asynchronously, while the push below (the
	 * point where a tool result becomes conversation content) is synchronous.
	 */
	private toolResultSpill?: ToolResultSpillContext

	/** Bytes one tool result may keep inline, as `ensureToolResultSpill` last set it. */
	get toolResultInlineBudget(): number {
		return this.toolResultSpill?.maxInlineBytes ?? ARTIFACT_SPILL_DEFAULTS.DEFAULT_INLINE_TOOL_RESULT_BYTES
	}

	/** The task's artifact store; see `getArtifactStore`. */
	private artifactStore?: ArtifactStore

	/** In-flight store construction, so concurrent callers share one resolve. */
	private artifactStoreInit?: Promise<void>

	/**
	 * Resolves (once) the artifact store for this task.
	 *
	 * Shared by every feature that persists oversized text: the push-time spill
	 * policy and the deterministic pruner that runs under context pressure.
	 * Failure is not fatal and is not retried per call: the callers degrade to
	 * "keep everything inline", which is exactly the pre-artifact behavior.
	 */
	public async getArtifactStore(): Promise<ArtifactStore | undefined> {
		if (this.artifactStore) {
			return this.artifactStore
		}

		if (!this.artifactStoreInit) {
			this.artifactStoreInit = (async () => {
				try {
					this.artifactStore = await ArtifactStore.forTask(this.globalStoragePath, this.taskId)
				} catch (error) {
					logger.warn("[Task#getArtifactStore] Artifact store unavailable:", error)
				} finally {
					this.artifactStoreInit = undefined
				}
			})()
		}

		await this.artifactStoreInit
		return this.artifactStore
	}

	/**
	 * Prepares (or refreshes) the tool-result spill policy for this task.
	 *
	 * Called from the tool-dispatch path before any result is pushed. Without a
	 * store an oversized result is cut to the budget instead of spilled, and the
	 * store is asked for again on the next call.
	 *
	 * @param maxInlineBytes - Byte budget a single tool result may occupy inline.
	 */
	public async ensureToolResultSpill(maxInlineBytes: number): Promise<void> {
		if (this.toolResultSpill?.store) {
			// The budget can change mid-task (setting, model switch); the store never does.
			this.toolResultSpill.maxInlineBytes = maxInlineBytes
			return
		}

		this.toolResultSpill = { store: await this.getArtifactStore(), maxInlineBytes }
	}

	/**
	 * Push a tool_result block to userMessageContent, preventing duplicates.
	 * Duplicate tool_use_ids cause API errors.
	 *
	 * The block goes in after the last tool_result, ahead of any text or image
	 * already pushed (a read_file image, user feedback): Anthropic rejects a
	 * tool_result that follows a non-tool_result block in the same message.
	 *
	 * This is the single choke point where a tool result becomes conversation
	 * content, so it is also where the spill policy runs: an oversized result is
	 * persisted as an artifact and replaced by a head/tail preview that cites
	 * the artifact id.
	 *
	 * @param toolResult - The tool_result block to add
	 * @param options.toolName - Canonical tool name, used for the spill bypass list
	 * @returns true if added, false if duplicate was skipped
	 */
	public pushToolResultToUserContent(
		toolResult: Anthropic.ToolResultBlockParam,
		options?: { toolName?: string },
	): boolean {
		const existingResult = this.userMessageContent.find(
			(block): block is Anthropic.ToolResultBlockParam =>
				block.type === "tool_result" && block.tool_use_id === toolResult.tool_use_id,
		)
		if (existingResult) {
			logger.warn(
				`[Task#pushToolResultToUserContent] Skipping duplicate tool_result for tool_use_id: ${toolResult.tool_use_id}`,
			)
			return false
		}

		// Compact profile: no read_artifact to bring a spilled result back, so the result is cut
		// in place (applyCompactToolResultCap) and never spilled. Read from the task's own profile.
		if (isCompactProfile(this.apiConfiguration)) {
			const content =
				typeof toolResult.content === "string"
					? applyCompactToolResultCap(toolResult.content, options?.toolName, this.toolResultInlineBudget)
					: toolResult.content
			this.insertToolResult(content === toolResult.content ? toolResult : { ...toolResult, content })
			return true
		}

		this.insertToolResult(toolResult)

		if (typeof toolResult.content === "string" && this.toolResultSpill) {
			this.spillToolResultInBackground(toolResult, toolResult.content, options?.toolName, this.toolResultSpill)
		}

		return true
	}

	private insertToolResult(toolResult: Anthropic.ToolResultBlockParam): void {
		const firstOther = this.userMessageContent.findIndex((block) => block.type !== "tool_result")
		if (firstOther === -1) {
			this.userMessageContent.push(toolResult)
		} else {
			this.userMessageContent.splice(firstOther, 0, toolResult)
		}
	}

	/**
	 * Tool-result spills whose artifact write has not settled yet. Each one
	 * swaps its block for the preview once the artifact is on disk.
	 */
	private readonly pendingToolResultSpills = new Set<Promise<void>>()

	/**
	 * Runs the spill policy for a result that is already in `userMessageContent`
	 * and, once the artifact file exists, replaces that block with the preview
	 * that cites it (or with the cut text when nothing could be saved).
	 *
	 * The write is asynchronous so a large result does not block the extension
	 * host. Until it settles the result simply stays inline: no preview ever
	 * cites an artifact that is not on disk. Consumers that hand
	 * `userMessageContent` on (the next API request, the flush to history) call
	 * `settlePendingToolResultSpills` first.
	 */
	private spillToolResultInBackground(
		block: Anthropic.ToolResultBlockParam,
		text: string,
		toolName: string | undefined,
		context: ToolResultSpillContext,
	): void {
		const pending = applyToolResultSpill(text, toolName, context)
			.then((spilled) => {
				if (spilled.text === text) {
					return
				}

				const index = this.userMessageContent.indexOf(block)
				if (index === -1) {
					// The block already left this turn (abort, reset): the preview
					// has nowhere to go and the artifact would be an orphan.
					const orphan = spilled.artifactPath
					if (orphan) {
						void fs.unlink(orphan).catch((error) =>
							logger.debug(`[Task] orphaned spill artifact not removed: ${String(error)}`, {
								orphan,
							}),
						)
					}
					return
				}

				this.userMessageContent[index] = { ...block, content: spilled.text }
			})
			.catch((error) => {
				// applyToolResultSpill already turns a failed write into a cut
				// result; anything else is a bug worth seeing, never a crash.
				logger.warn(`[Task#${this.taskId}] tool-result spill failed, keeping the result inline:`, error)
			})
			.finally(() => {
				this.pendingToolResultSpills.delete(pending)
			})

		this.pendingToolResultSpills.add(pending)
	}

	/**
	 * Waits until every pending tool-result spill has either swapped in its
	 * preview or given up (the result then stays inline).
	 */
	public async settlePendingToolResultSpills(): Promise<void> {
		while (this.pendingToolResultSpills.size > 0) {
			await Promise.all([...this.pendingToolResultSpills])
		}
	}
	didRejectTool = false
	didAlreadyUseTool = false
	didToolFailInCurrentTurn = false
	didCompleteReadingStream = false
	_started = false
	providerProfileChangeListener?: (config: { name: string; provider?: string }) => void

	// Native tool call streaming state (track which index each tool is at)
	streamingToolCallIndices: Map<string, number> = new Map()

	// Cached model info for current streaming session (set at start of each API request)
	// This prevents excessive getModel() calls during tool execution
	cachedStreamingModel?: { id: string; info: ModelInfo }

	// Token Tracking module
	public readonly tokenTracking: TaskTokenTracking

	// Cloud Sync Tracking
	cloudSyncedMessageTimestamps: Set<number> = new Set()

	// Initial status for the task's history item (set at creation time to avoid race conditions)
	readonly initialStatus?: "active" | "delegated" | "completed"

	// Callback for TaskMessageLog to restore todo list (wraps module-level function)
	readonly restoreTodoListForTask: () => void

	// Task history management (extracted from Task)
	readonly history: TaskMessageLog

	// Ask/Say communication protocol (extracted from Task)
	readonly askSay: TaskAskSay

	// Stream processing (extracted from Task)
	readonly streamProcessor: TaskStreamProcessor

	// Context management (extracted from Task)
	readonly contextManager: TaskContextManager

	// Lifecycle management (extracted from Task)
	readonly lifecycle: TaskLifecycle

	// Subtask delegation and resumption (extracted from Task)
	readonly subtasks: TaskSubtasks

	// API loop orchestration (extracted from Task)
	readonly apiLoop: TaskApiLoop

	// Headless background task controls (memory writer / parallel subagents).
	// All default to the inert foreground values so normal tasks are unaffected.
	readonly isBackground: boolean
	readonly historyLineage?: TaskHistoryLineage
	autoApprovalOverride?: AutoApprovalOverride
	/**
	 * A finished parallel subagent reopened from history: shown, never
	 * resumed. It ran in a git worktree that may be gone, and resuming it
	 * would run its toolset in the parent's workspace.
	 */
	readonly isReadOnlySubagent: boolean

	// MessageManager for high-level message operations (lazy initialized)
	private _messageManager?: MessageManager

	constructor({
		provider,
		apiConfiguration,
		enableCheckpoints = DEFAULT_ENABLE_CHECKPOINTS,
		checkpointTimeout = DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
		consecutiveMistakeLimit = DEFAULT_CONSECUTIVE_MISTAKE_LIMIT,
		taskId,
		task,
		images,
		historyItem,
		startTask = true,
		rootTaskId,
		parentTask,
		taskNumber = -1,
		onCreated,
		initialTodos,
		workspacePath,
		initialStatus,
		taskMode,
		isBackground = false,
		historyLineage,
		autoApprovalOverride,
	}: TaskOptions) {
		super()

		if (startTask && !task && !images && !historyItem) {
			throw new Error("Either historyItem or task/images must be provided")
		}

		if (
			!checkpointTimeout ||
			checkpointTimeout > MAX_CHECKPOINT_TIMEOUT_SECONDS ||
			checkpointTimeout < MIN_CHECKPOINT_TIMEOUT_SECONDS
		) {
			throw new Error(
				"checkpointTimeout must be between " +
					MIN_CHECKPOINT_TIMEOUT_SECONDS +
					" and " +
					MAX_CHECKPOINT_TIMEOUT_SECONDS +
					" seconds",
			)
		}

		this.taskId = historyItem ? historyItem.id : (taskId ?? uuidv7())
		this.rootTaskId = historyItem ? historyItem.rootTaskId : rootTaskId
		this.parentTaskId = historyItem ? historyItem.parentTaskId : parentTask?.taskId
		this.childTaskId = undefined

		this.metadata = {
			task: historyItem ? historyItem.task : task,
			images: historyItem ? [] : images,
		}

		// Normal use-case is usually retry similar history task with new workspace.
		this.workspacePath = parentTask
			? parentTask.workspacePath
			: (workspacePath ?? getWorkspacePath(path.join(os.homedir(), "Desktop")))

		this.instanceId = crypto.randomUUID().slice(0, 8)
		this.taskNumber = -1

		this.rooIgnoreController = new RooIgnoreController(this.cwd, historyLineage?.workspace)
		this.rooProtectedController = new RooProtectedController(this.cwd, protectionScope(provider))
		this.fileContextTracker = new FileContextTracker(provider, this.taskId)

		this.rooIgnoreController.initialize().catch((error) => {
			logger.error("Failed to initialize RooIgnoreController:", error)
		})

		this.apiConfiguration = apiConfiguration
		this.api = buildApiHandler(this.apiConfiguration)
		this.autoApprovalHandler = new AutoApprovalHandler()

		this.consecutiveMistakeLimit = consecutiveMistakeLimit
		this.effectiveMistakeLimit =
			consecutiveMistakeLimit > 0 || !isBackground ? consecutiveMistakeLimit : DEFAULT_CONSECUTIVE_MISTAKE_LIMIT
		this.providerRef = new WeakRef(provider)
		this.globalStoragePath = provider.context.globalStorageUri.fsPath
		this.diffViewProvider = new DiffViewProvider(this.cwd, this)
		this.enableCheckpoints = enableCheckpoints
		this.checkpointTimeout = checkpointTimeout

		this.parentTask = parentTask
		this.taskNumber = taskNumber
		this.initialStatus = initialStatus

		// Headless background-task controls (memory writer / parallel subagents).
		this.isBackground = isBackground
		this.historyLineage = historyLineage
		this.isReadOnlySubagent = !!historyItem?.isSubagent
		this.autoApprovalOverride = autoApprovalOverride

		// Store the task's mode and API config name when it's created.
		// For history items, use the stored values; for new tasks, we'll set them
		// after getting state.
		if (historyItem) {
			this._taskMode = historyItem.mode || defaultModeSlug
			this._taskApiConfigName = historyItem.apiConfigName
			this.taskModeReady = Promise.resolve()
			this.taskApiConfigReady = Promise.resolve()
			TelemetryService.instance.capture(TelemetryEventName.TASK_RESTARTED, { taskId: this.taskId })
		} else if (taskMode) {
			// Explicit per-task mode (headless background task / subagent): don't
			// read or mutate the global current mode.
			this._taskMode = taskMode
			this._taskApiConfigName = undefined
			this.taskModeReady = Promise.resolve()
			this.taskApiConfigReady = Promise.resolve()
		} else {
			// For new tasks, don't set the mode/apiConfigName yet - wait for async initialization.
			this._taskMode = undefined
			this._taskApiConfigName = undefined
			// Note: lifecycle methods will be called after lifecycle module is initialized below
			this.taskModeReady = Promise.resolve()
			this.taskApiConfigReady = Promise.resolve()
			TelemetryService.instance.capture(TelemetryEventName.TASK_CREATED, { taskId: this.taskId })
		}

		this.messageQueueService = new MessageQueueService()

		this.messageQueueStateChangedHandler = () => {
			this.emit(TumbleCodeEventName.TaskUserMessage, this.taskId)
			this.emit(TumbleCodeEventName.QueuedMessagesUpdated, this.taskId, this.messageQueueService.messages)
			this.providerRef.deref()?.postStateToWebviewWithoutTaskHistory()
		}

		this.messageQueueService.on("stateChanged", this.messageQueueStateChangedHandler)

		// Every helper module below receives `this` typed as its narrow Access
		// interface, without a cast. Task members those interfaces list are
		// therefore not `private`; __tests__/Task.access-types.spec.ts pins the
		// assignability so a drift fails `tsc` instead of hiding behind a cast.
		//
		// Initialize TaskLifecycle for lifecycle management FIRST
		// because it's needed for setupProviderProfileChangeListener and mode/api config initialization
		// Pass Task as TaskLifecycleAccess for property access.
		this.lifecycle = new TaskLifecycle(this)

		// Listen for provider profile changes to update parser state
		this.lifecycle.setupProviderProfileChangeListener(provider)

		this.toolRepetitionDetector = new ToolRepetitionDetector(this.effectiveMistakeLimit)

		// Initialize todo list if provided
		if (initialTodos && initialTodos.length > 0) {
			this.todoList = initialTodos
		}

		// Initialize TokenTracking module (handles token usage, tool usage metrics, and status)
		// Pass Task as TaskTokenTrackingAccess for property access
		this.tokenTracking = new TaskTokenTracking(this)

		// Initialize restoreTodoListForTask callback and TaskMessageLog
		// Pass Task as TaskMessageLogAccess so property reads/writes go through the live
		// Task instance (critical for mutable primitives like abort, assistantMessageSavedToHistory).
		this.restoreTodoListForTask = () => restoreTodoListForTask(this)
		this.history = new TaskMessageLog(this)

		// Initialize TaskAskSay for the ask/say communication protocol
		// Pass Task as TaskAskSayAccess so property reads/writes go through the live
		// Task instance (critical for mutable primitives like askResponse, lastMessageTs).
		this.askSay = new TaskAskSay(this)

		// Initialize TaskStreamProcessor for stream processing logic
		// Pass Task as TaskStreamProcessorAccess for property access, plus the full Task
		// reference for presentAssistantMessage() calls which require the complete Task object.
		this.streamProcessor = new TaskStreamProcessor(this, this)

		// Initialize TaskContextManager for context management logic
		// Pass Task as TaskContextManagerAccess for property access.
		this.contextManager = new TaskContextManager(this)

		// Initialize TaskSubtasks for subtask delegation and resumption logic
		// Pass Task as TaskSubtasksAccess for property access.
		this.subtasks = new TaskSubtasks(this)

		// Initialize TaskApiLoop for API request loop orchestration
		// Pass Task as TaskApiLoopAccess for property access.
		this.apiLoop = new TaskApiLoop(this)

		// Memory background writers: run extraction/consolidation when this task
		// completes normally. `AttemptCompletionTool` emits `TaskCompleted` only
		// when the completion_result ask is answered with "yes" (API clients,
		// delegated subtasks). The VS Code chat never sends that answer: leaving
		// a finished task there is an abandoned abort, which runs the writers in
		// `TaskLifecycle.prepareAbort` when `awaitingCompletionAcceptance` is set.
		// The flag is cleared once the ask is answered, so the two entry points
		// never both fire for one completion. Gated to the main agent
		// internally. The listener is cleaned up by `removeAllListeners()` in
		// dispose().
		this.on(TumbleCodeEventName.TaskCompleted, () => {
			// Background tasks (the memory writer itself, parallel subagents) must
			// not spawn their own memory writers — that would recurse.
			if (this.isBackground) return
			try {
				this.lifecycle.triggerMemoryBackgroundWriters()
			} catch (error) {
				logger.error(
					`[Task#${this.taskId}.${this.instanceId}] memory writers on completion failed:`,
					error instanceof Error ? error.message : String(error),
				)
			}
		})

		// Now initialize mode/api config for new tasks (after lifecycle is ready)
		if (!historyItem && !taskMode) {
			this.taskModeReady = this.lifecycle.initializeTaskMode(provider)
			this.taskApiConfigReady = this.lifecycle.initializeTaskApiConfigName(provider)
		}

		onCreated?.(this)

		if (startTask) {
			this._started = true
			if (task || images) {
				this.lifecycle.startTask(task, images)
			} else {
				// The check at the top of the constructor guarantees a historyItem here.
				this.lifecycle.resumeTaskFromHistory().catch((error) => {
					if (this.abandoned || this.abort) {
						return
					}
					logger.error(
						`[Task#${this.taskId}.${this.instanceId}] resumeTaskFromHistory failed:`,
						error instanceof Error ? error.message : String(error),
					)
					const provider = this.providerRef.deref()
					provider?.postStateToWebview().catch((postError) => {
						// Best effort: the resume failure is already logged above.
						logger.debug(
							`[Task#${this.taskId}] postStateToWebview after resume failure: ${String(postError)}`,
							{
								ctx: "Task",
							},
						)
					})
				})
			}
		}
	}

	/**
	 * Get the task mode asynchronously, ensuring it's properly initialized.
	 * Delegates to TaskLifecycle module.
	 *
	 * @returns Promise resolving to the task mode string
	 * @public
	 */
	public async getTaskMode(): Promise<string> {
		return this.lifecycle.getTaskMode()
	}

	/**
	 * Get the task mode synchronously. This should only be used when you're certain
	 * that the mode has already been initialized.
	 * Delegates to TaskLifecycle module.
	 *
	 * @throws {Error} If the mode hasn't been initialized yet
	 * @returns The task mode string
	 * @public
	 */
	public get taskMode(): string {
		return this.lifecycle.taskMode
	}

	/**
	 * Get the task API config name synchronously.
	 * Delegates to TaskLifecycle module.
	 *
	 * @returns The task API config name string or undefined
	 * @public
	 */
	public get taskApiConfigName(): string | undefined {
		return this.lifecycle.taskApiConfigName
	}

	/**
	 * Update the task's API config name.
	 * Delegates to TaskLifecycle module.
	 *
	 * @param apiConfigName - The new API config name to set
	 * @internal
	 */
	public setTaskApiConfigName(apiConfigName: string | undefined): void {
		this.lifecycle.setTaskApiConfigName(apiConfigName)
	}

	/**
	 * Update the task's mode after a mode switch has been persisted.
	 * Delegates to TaskLifecycle module.
	 *
	 * @param mode - The new mode slug
	 * @internal
	 */
	public setTaskMode(mode: string): void {
		this.lifecycle.setTaskMode(mode)
		this.apiLoop.restartModeBudget()
	}

	/** A message from the user starts the mode's request budget over, see TaskApiLoop#restartModeBudget. */
	restartModeBudget(): void {
		this.apiLoop.restartModeBudget()
	}

	static create(options: TaskOptions): [Task, Promise<void>] {
		const instance = new Task({ ...options, startTask: false })
		const { images, task, historyItem } = options
		let promise

		if (images || task) {
			promise = instance.lifecycle.startTask(task, images)
		} else if (historyItem) {
			promise = instance.lifecycle.resumeTaskFromHistory()
		} else {
			throw new Error("Either historyItem or task/images must be provided")
		}

		return [instance, promise]
	}

	// API Messages

	// NOTE: We intentionally do NOT mutate stored messages to merge consecutive user turns.
	// For API requests, consecutive same-role messages are merged via mergeConsecutiveApiMessages()
	// so rewind/edit behavior can still reference original message boundaries.

	async overwriteApiConversationHistory(newHistory: ApiMessage[]) {
		return this.history.overwriteApiConversationHistory(newHistory)
	}

	/**
	 * Flush any pending tool results to the API conversation history.
	 *
	 * This is critical when the task is about to be
	 * delegated (e.g., via new_task). Before delegation, if other tools were
	 * called in the same turn before new_task, their tool_result blocks are
	 * accumulated in `userMessageContent` but haven't been saved to the API
	 * history yet. If we don't flush them before the parent is disposed,
	 * the API conversation will be incomplete and cause 400 errors when
	 * the parent resumes (missing tool_result for tool_use blocks).
	 *
	 * NOTE: The assistant message is typically already in history by the time
	 * tools execute (added in recursivelyMakeClineRequests after streaming completes).
	 * So we usually only need to flush the pending user message with tool_results.
	 */
	public async flushPendingToolResultsToHistory(): Promise<boolean> {
		return this.history.flushPendingToolResultsToHistory()
	}

	/**
	 * Public wrapper to retry saving the API conversation history.
	 * Uses exponential backoff: up to 3 attempts with delays of 100 ms, 500 ms, 1500 ms.
	 * Used by delegation flow when flushPendingToolResultsToHistory reports failure.
	 */
	public async retrySaveApiConversationHistory(): Promise<boolean> {
		return this.history.retrySaveApiConversationHistory()
	}

	// Cline Messages

	public async overwriteClineMessages(newMessages: ClineMessage[]) {
		return this.history.overwriteClineMessages(newMessages)
	}

	// Note that `partial` has three valid states true (partial message),
	// false (completion of partial message), undefined (individual complete
	// message).
	async ask(
		type: ClineAsk,
		text?: string,
		partial?: boolean,
		progressStatus?: ToolProgressStatus,
		isProtected?: boolean,
	): Promise<{ response: ClineAskResponse; text?: string; images?: string[] }> {
		return this.askSay.ask(type, text, partial, progressStatus, isProtected)
	}

	handleWebviewAskResponse(askResponse: ClineAskResponse, text?: string, images?: string[]) {
		this.askSay.handleWebviewAskResponse(askResponse, text, images)
	}

	/**
	 * Cancel any pending auto-approval timeout.
	 * Called when user interacts (types, clicks buttons, etc.) to prevent the timeout from firing.
	 */
	public cancelAutoApprovalTimeout(): void {
		this.askSay.cancelAutoApprovalTimeout()
	}

	public approveAsk({ text, images }: { text?: string; images?: string[] } = {}) {
		this.askSay.approveAsk({ text, images })
	}

	public denyAsk({ text, images }: { text?: string; images?: string[] } = {}) {
		this.askSay.denyAsk({ text, images })
	}

	public supersedePendingAsk(): void {
		this.askSay.supersedePendingAsk()
	}

	/**
	 * Updates the API configuration and rebuilds the API handler.
	 * There is no tool-protocol switching or tool parser swapping.
	 *
	 * @param newApiConfiguration - The new API configuration to use
	 */
	public updateApiConfiguration(newApiConfiguration: ProviderSettings): void {
		// Update the configuration and rebuild the API handler. The replaced
		// handler releases its subscriptions (a request may still be streaming
		// on it, which dispose leaves alone).
		const replacedApi = this.api
		this.apiConfiguration = newApiConfiguration
		this.api = buildApiHandler(this.apiConfiguration)
		replacedApi?.dispose?.()
		// Invalidate the cached MemoryCoordinator so the next lazy-getter
		// access rebuilds it against the new handler. Without this, memory-recall
		// side-queries keep running on the old (possibly dead-credentials)
		// handler after a mid-task profile switch (MEM-1).
		this._memoryCoordinator = undefined
		// Invalidate the cached condense (context-compaction) handler so the
		// next access rebuilds the BackgroundModelHandler against the new
		// `this.api` (fallback) and re-resolves the background profile. Without
		// this, a mid-task profile switch would keep condensing on the old
		// handler.
		this._condenseApiHandler?.background?.dispose?.()
		this._condenseApiHandler = undefined
		this._condenseApiHandlerConfigId = undefined
		this._condensePassthrough = undefined
	}

	public async submitUserMessage(
		text: string,
		images?: string[],
		mode?: string,
		providerProfile?: string,
	): Promise<void> {
		try {
			text = (text ?? "").trim()
			images = images ?? []

			if (text.length === 0 && images.length === 0) {
				return
			}

			const provider = this.providerRef.deref()

			if (provider) {
				if (mode) {
					// The task runs in its own mode (not the provider's), so the focused task
					// switches the way the mode selector does; that also updates provider state.
					if (provider.getCurrentTask() === this) {
						await provider.handleModeSwitch(mode)
					} else {
						await provider.setMode(mode)
					}
				}

				if (providerProfile) {
					await provider.setProviderProfile(providerProfile)

					// Update this task's API configuration to match the new profile
					// This ensures the parser state is synchronized with the selected model
					const newState = await provider.getState()
					if (newState?.apiConfiguration) {
						this.updateApiConfiguration(newState.apiConfiguration)
					}
				}

				// Handle the message directly instead of routing through the webview.
				// This avoids a race condition where the webview's message state hasn't
				// hydrated yet, causing it to interpret the message as a new task request.
				// A task that asks nothing now never reads an answer (its next ask
				// clears it), so the message is queued, as in the chat: the next ask
				// takes it and shows it as the user's reply.
				if (this.askSay.isWaitingForAnswer()) {
					this.emit(TumbleCodeEventName.TaskUserMessage, this.taskId)
					this.askSay.handleWebviewAskResponse("messageResponse", text, images)
				} else {
					// The queue's own change handler emits TaskUserMessage.
					this.messageQueueService.addMessage(text, images)
				}
			} else {
				logger.error("[Task#submitUserMessage] Provider reference lost")
			}
		} catch (error) {
			logger.error("[Task#submitUserMessage] Failed to submit user message:", error)
		}
	}

	async handleTerminalOperation(terminalOperation: "continue" | "abort") {
		if (terminalOperation === "continue") {
			this.terminalProcess?.continue()
		} else if (terminalOperation === "abort") {
			this.terminalProcess?.abort()
		}
	}

	public async condenseContext(): Promise<void> {
		return this.contextManager.condenseContext()
	}

	async say(
		type: ClineSay,
		text?: string,
		images?: string[],
		partial?: boolean,
		checkpoint?: Record<string, unknown>,
		progressStatus?: ToolProgressStatus,
		options: {
			isNonInteractive?: boolean
		} = {},
		contextCondense?: ContextCondense,
		contextTruncation?: ContextTruncation,
	): Promise<undefined> {
		return this.askSay.say(
			type,
			text,
			images,
			partial,
			checkpoint,
			progressStatus,
			options,
			contextCondense,
			contextTruncation,
		)
	}

	async sayAndCreateMissingParamError(toolName: ToolName, paramName: string, relPath?: string) {
		return this.askSay.sayAndCreateMissingParamError(toolName, paramName, relPath)
	}

	// Lifecycle
	// Start / Resume / Abort / Dispose

	/**
	 * Manually start a **new** task when it was created with `startTask: false`.
	 * Delegates to TaskLifecycle module.
	 */
	public start(): void {
		this.lifecycle.start()
	}

	/**
	 * Cancels the current HTTP request if one is in progress.
	 * Delegates to TaskLifecycle module.
	 *
	 * @param destroyClient - If true, tells the provider to destroy its client to sever connections.
	 */
	public cancelCurrentRequest(destroyClient: boolean = false): void {
		this.lifecycle.cancelCurrentRequest(destroyClient)
	}

	/**
	 * Force emit a final token usage update, ignoring throttle.
	 * Called before task completion or abort to ensure final stats are captured.
	 */
	public emitFinalTokenUsageUpdate(): void {
		this.tokenTracking.emitFinalTokenUsageUpdate()
	}

	/**
	 * Abort the task, stopping any running operations and cleaning up.
	 * Delegates to TaskLifecycle module.
	 *
	 * @param isAbandoned - If true, marks the task as abandoned
	 */
	public async abortTask(isAbandoned = false): Promise<void> {
		return this.lifecycle.abortTask(isAbandoned)
	}

	/**
	 * End a background task (parallel subagent) that is stuck (`stuck`: it kept
	 * failing tool calls, or kept repeating one call, after a hint to change
	 * course) or that went on past its mode's request budget after a reminder
	 * (`budget`, ModeConfig.maxRequests). A background task has nobody to ask,
	 * so this is what stops it; it runs for as many turns as its work needs
	 * otherwise. `message` says what it kept doing and reaches the fan-out
	 * parent through awaitTaskCompletion.
	 */
	public async stopBackgroundTask(reason: "stuck" | "budget" | "context", message: string): Promise<void> {
		this.stopMessage = message
		logger.warn(`[Task#${this.taskId}.${this.instanceId}] Background task stopped (${reason}): ${message}`)
		this.abortReason = reason
		await this.abortTask()
	}

	/**
	 * End a delegated task that reached its context limit (TaskApiLoop.handleSubtaskContextLimit).
	 * A subagent stops like a stuck one, with `abortReason` "context"; a new_task child returns its
	 * last words to its parent as its result. Either way childReportNotes tells the parent it is a
	 * handoff and lists the TODO items left open. A child whose parent no longer waits is aborted.
	 */
	public async handOverAtContextLimit(message: string): Promise<void> {
		if (this.isBackground) {
			return this.stopBackgroundTask("context", message)
		}
		const returned = await this.providerRef.deref()?.reopenParentFromDelegation({
			parentTaskId: this.parentTaskId!,
			childTaskId: this.taskId,
			completionResultSummary: lastSayText(this.clineMessages) ?? message,
			notes: childReportNotes(this),
		})
		if (!returned) {
			await this.say("error", `Task stopped: ${message}`)
			this.abortReason = "context"
			await this.abortTask()
		}
	}

	/**
	 * Track terminal lifecycle events so `dispose()` can emit a final
	 * `TaskAborted` when the task is torn down without one. Overriding `emit`
	 * (rather than wrapping each call site) catches every emitter —
	 * `TaskLifecycle.abortTask`, `AttemptCompletionTool`, and any future
	 * caller — through a single chokepoint.
	 */
	public override emit<K extends keyof TaskEvents>(event: K, ...args: TaskEvents[K]): boolean {
		if (event === TumbleCodeEventName.TaskCompleted || event === TumbleCodeEventName.TaskAborted) {
			this.terminalEventEmitted = true
		}
		// Cast through unknown: Node's EventEmitter typings use a conditional
		// `Args<K, T>` that TypeScript can't relate back to `TaskEvents[K]` when
		// spreading generic rest tuples. The runtime behaviour is correct.
		return (super.emit as (event: K, ...args: TaskEvents[K]) => boolean)(event, ...args)
	}

	/**
	 * Dispose of all task resources.
	 * Delegates to TaskLifecycle module for most cleanup, with Task-specific
	 * cleanup for EventEmitter listeners.
	 *
	 * If no terminal event (`TaskCompleted` / `TaskAborted`) has been emitted
	 * yet, emits `TaskAborted` BEFORE removing listeners so that waiters like
	 * `awaitTaskCompletion` resolve instead of hanging forever. This covers
	 * direct `dispose()` calls that bypass `abortTask()` (e.g. test cleanup,
	 * extension shutdown). The `terminalEventEmitted` flag prevents
	 * double-emission when `dispose()` is reached via `abortTask()` (which
	 * already emitted `TaskAborted` before calling `this.lifecycle.dispose()`).
	 */
	public dispose(): void {
		// If no terminal event has fired, emit TaskAborted now so waiters
		// (awaitTaskCompletion, provider event forwarding)
		// resolve. This MUST happen before removeAllListeners() so the handlers
		// are still attached and can run.
		if (!this.terminalEventEmitted) {
			try {
				this.emit(TumbleCodeEventName.TaskAborted)
			} catch (error) {
				logger.error(
					`[Task#${this.taskId}.${this.instanceId}] Error emitting final TaskAborted during dispose:`,
					error instanceof Error ? error.message : String(error),
				)
			}
		}

		// The last recorded LLM exchange sends what it still owes (an unfinished
		// exchange records the partial answer).
		flushExchanges(this)

		// A held partial message post and its timer go with the task.
		this.history.dropHeldPartialPost()

		// Delegate most cleanup to lifecycle module
		this.lifecycle.dispose()

		// Handlers release their subscriptions (e.g. VS Code LM's configuration listener).
		this.api?.dispose?.()
		this._condenseApiHandler?.background?.dispose?.()

		// Task-specific cleanup: remove all event listeners
		// (EventEmitter is on Task itself, not accessible through lifecycle interface)
		try {
			this.removeAllListeners()
		} catch (error) {
			logger.error("Error removing event listeners:", error)
		}
	}

	// Subtasks
	// Spawn / Wait / Complete
	// Delegates to TaskSubtasks module

	/**
	 * Resume parent task after delegation completion without showing resume ask.
	 * Delegates to TaskSubtasks module.
	 *
	 * This method:
	 * - Clears any pending ask states
	 * - Resets abort and streaming flags
	 * - Ensures next API call includes full context
	 * - Immediately continues task loop without user interaction
	 */
	public async resumeAfterDelegation(): Promise<void> {
		return this.subtasks.resumeAfterDelegation()
	}

	// Task Loop

	/**
	 * Initiates the task loop that drives recursive API requests.
	 * Delegates to TaskApiLoop module.
	 *
	 * @param userContent - The initial user content to send
	 */
	async initiateTaskLoop(userContent: Anthropic.Messages.ContentBlockParam[]): Promise<void> {
		return this.apiLoop.initiateTaskLoop(userContent)
	}

	/**
	 * Build the system prompt with MCP, mode, and custom instructions.
	 * Kept on Task: TaskContextManager reaches it through its Access interface.
	 * Delegates to TaskApiLoop module. `cycleState` is the request cycle's
	 * snapshot (P5); standalone callers omit it and the builder reads live.
	 */
	async getSystemPrompt(cycleState?: import("../webview/ProviderStateBuilder").ProviderState): Promise<string> {
		return this.apiLoop.getSystemPrompt(cycleState)
	}

	/**
	 * Attempt an API request with retry logic.
	 * Kept on Task as the spec-facing entry point; delegates to TaskApiLoop.
	 */
	public async *attemptApiRequest(
		retryAttempt: number = 0,
		options: {
			skipProviderRateLimit?: boolean
			contextAlreadyManaged?: boolean
			rateLimitRetries?: number
			/** The cycle's stable-state snapshot (P5); omit for a live read. */
			cycleState?: import("../webview/ProviderStateBuilder").ProviderState
		} = {},
	): ApiStream {
		yield* this.apiLoop.attemptApiRequest(retryAttempt, options)
	}

	// Checkpoints

	public async checkpointSave(force: boolean = false, suppressMessage: boolean = false) {
		return checkpointSave(this, force, suppressMessage)
	}

	public async checkpointRestore(options: CheckpointRestoreOptions) {
		return checkpointRestore(this, options)
	}

	public async checkpointDiff(options: CheckpointDiffOptions) {
		return checkpointDiff(this, options)
	}

	/**
	 * Turns in a row with a mistake. Every failing call does `++` and a success sets 0, but the
	 * model reads the errors of a turn only after it, so one turn adds at most one.
	 */
	public get consecutiveMistakeCount(): number {
		return this.mistakeCount
	}

	public set consecutiveMistakeCount(count: number) {
		if (count === 0) {
			this.mistakesBeforeTurn = 0
		}
		this.mistakeCount = Math.min(count, this.mistakesBeforeTurn + 1)
	}

	// Metrics (delegate to TokenTracking module)

	public combineMessages(messages: ClineMessage[]): ClineMessage[] {
		return this.tokenTracking.combineMessages(messages)
	}

	public getTokenUsage(): TokenUsage {
		return this.tokenTracking.getTokenUsage()
	}

	public recordToolUsage(toolName: ToolName): void {
		this.tokenTracking.recordToolUsage(toolName)
	}

	public recordToolError(toolName: ToolName, error?: string): void {
		// Every site that grows `consecutiveMistakeCount` because a tool call failed also
		// records the error here, so this is the one place that knows which tool the model
		// is currently getting wrong. The consecutive-mistake guidance reads it to attach
		// that tool's minimal valid example. It is cleared on a no-tool-used turn, where a
		// stale name would invite a pointless re-call of a tool that had succeeded.
		this.lastToolErrorName = toolName
		this.tokenTracking.recordToolError(toolName, error)
		// Attach the error to the error report of the tool call being run, if any.
		noteToolFailure(this, error)
	}

	// Getters: status and queue live in TaskAskSay (which owns the pending asks),
	// token usage in TaskTokenTracking.

	public get taskStatus(): TaskStatus {
		return this.askSay.taskStatus
	}

	public get taskAsk(): ClineMessage | undefined {
		return this.askSay.taskAsk
	}

	public get queuedMessages(): QueuedMessage[] {
		return this.askSay.queuedMessages
	}

	public get tokenUsage(): TokenUsage | undefined {
		return this.tokenTracking.tokenUsage
	}

	public get cwd(): string {
		return this.workspacePath
	}

	/**
	 * Provides convenient access to high-level message operations.
	 * Uses lazy initialization - the MessageManager is only created when first accessed.
	 * Subsequent accesses return the same cached instance.
	 *
	 * ## Important: Single Coordination Point
	 *
	 * **All MessageManager operations must go through this getter** rather than
	 * instantiating `new MessageManager(task)` directly. This ensures:
	 * - A single shared instance for consistent behavior
	 * - Centralized coordination of all rewind/message operations
	 * - Ability to add internal state or instrumentation in the future
	 *
	 * @example
	 * ```typescript
	 * // Correct: Use the getter
	 * await task.messageManager.rewindToTimestamp(ts)
	 *
	 * // Incorrect: Do NOT create new instances directly
	 * // const manager = new MessageManager(task) // Don't do this!
	 * ```
	 */
	get messageManager(): MessageManager {
		if (!this._messageManager) {
			this._messageManager = new MessageManager(this)
		}
		return this._messageManager
	}

	/**
	 * Submit the next queued user message, if any (see TaskAskSay.processQueuedMessages).
	 * Tools call it after a write so a message queued meanwhile is not left waiting.
	 */
	public processQueuedMessages(): void {
		this.askSay.processQueuedMessages()
	}

	/**
	 * Emit token usage update with debouncing.
	 * This is exposed for TaskMessageLog to call when saving messages.
	 */
	public debouncedEmitTokenUsage(tokenUsage: TokenUsage, toolUsage: ToolUsage): void {
		this.tokenTracking.emitTokenUsageUpdate(tokenUsage, toolUsage)
	}

	// Expose token tracking snapshots for testing/debugging
	public get tokenUsageSnapshot(): TokenUsage | undefined {
		return this.tokenTracking.tokenUsageSnapshot
	}

	public set tokenUsageSnapshot(value: TokenUsage | undefined) {
		this.tokenTracking.tokenUsageSnapshot = value
	}

	public get toolUsageSnapshot(): ToolUsage | undefined {
		return this.tokenTracking.toolUsageSnapshot
	}

	public set toolUsageSnapshot(value: ToolUsage | undefined) {
		this.tokenTracking.toolUsageSnapshot = value
	}
}
