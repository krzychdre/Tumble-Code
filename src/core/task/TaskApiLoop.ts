import { Anthropic } from "@anthropic-ai/sdk"
import pWaitFor from "p-wait-for"
import {
	type ModelInfo,
	type ProviderSettings,
	type TokenUsage,
	type ToolName,
	type ClineApiReqCancelReason,
	type ClineApiReqInfo,
	type ClineMessage,
	TumbleCodeEventName,
	TelemetryEventName,
	ConsecutiveMistakeError,
	getApiProtocol,
	getModelId,
	isRetiredProvider,
	SETTINGS_DEFAULTS,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"
import { type ApiHandler } from "../../api"
import { type ApiStream, type ApiStreamChunk } from "../../api/transform/stream"
import { isAutoRetryableApiError, isRepeatedBadRequest } from "../../api/apiErrors"
import { getEffectiveApiHistory } from "../condense"
import { processUserContentMentions } from "../mentions/processUserContentMentions"
import { getCurrentProfileId } from "./currentProfileId"
import { formatResponse } from "../prompts/responses"
import { taskOrigin } from "../prompts/system-prompt-input"
import { getEnvironmentDetails } from "../environment/getEnvironmentDetails"
import { type TaskMessageLog } from "./TaskMessageLog"
import { type TaskAskSay } from "./TaskAskSay"
import { type TaskStreamProcessor } from "./TaskStreamProcessor"
import { type AbortStreamFn, type UpdateApiReqMsgFn } from "./StreamProcessorTypes"
import { type TaskContextManager } from "./TaskContextManager"
import { findLastIndex, getModelMaxOutputTokens } from "@tumble-code/core/browser"
import { flattenMessagesForTokenCount } from "../../utils/flattenMessagesForTokenCount"
import { perfCounters, diffPerfCounters, formatPerfCounters } from "../../utils/perfCounters"
import { t } from "../../i18n"
import { getModeBySlug } from "../../shared/modes"
import { type ClineProvider } from "../webview/ClineProvider"
import { type ProviderState } from "../webview/ProviderStateBuilder"
import { FileContextTracker } from "../context-tracking/FileContextTracker"
import { RooIgnoreController } from "../ignore/RooIgnoreController"
import { AutoApprovalHandler } from "../auto-approval"
import { presentAssistantMessage } from "../assistant-message"
import { type AssistantMessageContent } from "../assistant-message"
import { ApiRequestBuilder } from "./ApiRequestBuilder"
import { type DiffViewProvider } from "../../integrations/editor/DiffViewProvider"
import { type ToolRepetitionDetector } from "../tools/ToolRepetitionDetector"
import { RetryHandler, apiErrorDisplayText, isRateLimitError, setLastGlobalApiRequestTime } from "./RetryHandler"
import {
	TaskAbortFlagAccess,
	TaskApiConfigurationAccess,
	TaskApiConversationHistoryAccess,
	TaskApiHandlerAccess,
	TaskBackgroundFlagAccess,
	TaskCloudSyncTimestampsAccess,
	TaskClineMessagesAccess,
	TaskIdAccess,
	TaskProviderRefAccess,
	TaskWorkingDirectoryAccess,
} from "./access-groups"
import { type MemoryCoordinator } from "../memory/memoryTaskIntegration"
import { getApiRequestTimeout } from "../../api/providers/utils/timeout-config"
import type { Task } from "./Task"
import { logger } from "../../utils/logging"
import { withoutEnvironmentDetails } from "./TaskMessageLog.helpers"
import {
	captureApiRequest,
	reportApiError,
	reportEmptyResponse,
	reportMistakeLimit,
} from "../diagnostics/ErrorReporter"
import { beginExchange, completeExchange, failExchange, finishExchangeTurn } from "../dataset/ExchangeRecorder"
import { runWithWireCapture } from "../../api/providers/utils/wire-capture"
import { learnFromImageRefusal } from "../images/imageLimits"

/** Thrown when the user stops at the auto-approval limit; a decision, not an API failure. */
const AUTO_APPROVAL_LIMIT_MESSAGE = "Auto-approval limit reached and user did not approve continuation"

/** Requests a task may make past its mode's budget (the first carries the reminder) before it is stopped. */
const MODE_BUDGET_GRACE_REQUESTS = 2

/** Refits after image refusals per request, before the refusal takes the normal error path. */
const MAX_IMAGE_RETRIES = 3

/**
 * Matches mid-stream provider errors caused by unescaped control characters
 * (such as raw newlines or tabs) inside JSON tool call arguments.
 */
const CONTROL_CHAR_TOOL_ARGS_ERROR_PATTERN = /tool arguments are not valid JSON:.*control character/i

/** Concise retry hint injected once when tool call JSON arguments contain unescaped control characters. */
export const CONTROL_CHAR_TOOL_ARGS_RETRY_HINT =
	"[ERROR] Your previous tool call was rejected because its JSON arguments contained an unescaped control character. " +
	"When calling tools, always escape newlines as \\n, carriage returns as \\r, tabs as \\t, and other control characters as \\u00XX inside JSON string values."

function isControlCharToolArgsError(error: unknown): boolean {
	if (error === undefined || error === null) {
		return false
	}
	return CONTROL_CHAR_TOOL_ARGS_ERROR_PATTERN.test(apiErrorDisplayText(error))
}

/**
 * Interface for Task access needed by TaskApiLoop.
 * This is a narrow interface to minimize coupling between modules.
 */
export interface TaskApiLoopAccess
	extends
		TaskIdAccess,
		TaskProviderRefAccess,
		TaskAbortFlagAccess,
		TaskApiHandlerAccess,
		TaskApiConfigurationAccess,
		TaskApiConversationHistoryAccess,
		TaskClineMessagesAccess,
		TaskCloudSyncTimestampsAccess,
		TaskBackgroundFlagAccess,
		TaskWorkingDirectoryAccess {
	instanceId: string
	readonly parentTaskId?: string

	// Abort state
	abandoned: boolean
	abortReason?: ClineApiReqCancelReason
	// Why a background task ended on a non-retryable API error (see Task#apiFailureMessage).
	apiFailureMessage?: string

	// Non-destructive microcompaction: transient set of tool_use_ids whose results
	// are cleared, and `reasoning:<ts>` keys (reasoningTrimKey) whose reasoning is
	// trimmed, on the outgoing request copy (stored history stays pristine).
	microcompactedIds: Set<string>

	// Estimated tokens the previous request's send-time strip removed. Added back to
	// the provider-reported context size before the threshold check so the gate sees
	// the pristine history size. See Task#microcompactStrippedTokens.
	microcompactStrippedTokens: number

	// Mistake tracking
	consecutiveMistakeCount: number
	/** See Task#mistakesBeforeTurn. */
	mistakesBeforeTurn: number
	consecutiveMistakeLimit: number
	/** See Task#effectiveMistakeLimit. */
	effectiveMistakeLimit: number
	consecutiveNoToolUseCount: number
	consecutiveNoAssistantMessagesCount: number
	/** Tool whose failure last grew `consecutiveMistakeCount`; see Task#lastToolErrorName. */
	lastToolErrorName?: string

	// State flags
	skipPrevResponseIdOnce: boolean
	isInitialized: boolean
	isPaused: boolean
	currentRequestAbortController?: AbortController
	requestThinkingPrefix?: string
	didFinishAbortingStream: boolean
	isStreaming: boolean
	isWaitingForFirstChunk: boolean

	// Workspace and controllers
	fileContextTracker: FileContextTracker
	rooIgnoreController?: RooIgnoreController

	// Diff and tools
	diffViewProvider: DiffViewProvider
	toolRepetitionDetector: ToolRepetitionDetector
	autoApprovalHandler: AutoApprovalHandler

	// Streaming state (for presentAssistantMessage)
	assistantMessageContent: AssistantMessageContent[]
	userMessageContent: (Anthropic.TextBlockParam | Anthropic.ImageBlockParam | Anthropic.ToolResultBlockParam)[]
	userMessageContentReady: boolean
	/** Swaps spilled tool results for their previews once the artifacts exist (P10). */
	settlePendingToolResultSpills(): Promise<void>
	didRejectTool: boolean
	didAlreadyUseTool: boolean
	cachedStreamingModel?: { id: string; info: ModelInfo }

	// Delegated modules
	history: TaskMessageLog
	askSay: TaskAskSay
	streamProcessor: TaskStreamProcessor
	contextManager: TaskContextManager
	// Memory recall coordinator (undefined if memory is disabled / no handler).
	memoryCoordinator?: MemoryCoordinator
	// Monotonic loop iteration counter, advanced each executeApiRequestCycle
	// entry. Used by the memory recall consume-once guard.
	apiLoopIteration?: number
	// isBackground (TaskBackgroundFlagAccess): background tasks must not
	// receive delegation tools (no nested fan-outs).
	/** Ends a stuck or over-budget background task, see Task#stopBackgroundTask. */
	stopBackgroundTask(reason: "stuck" | "budget", message: string): Promise<void>
	/** See Task#contextHandoff. */
	contextHandoff: boolean
	/** Ends a delegated task at its context limit, see Task#handOverAtContextLimit. */
	handOverAtContextLimit(message: string): Promise<void>

	// Methods needed
	emit: (event: any, ...args: any[]) => boolean
	getTokenUsage(): TokenUsage
	// The task's own mode (see Task#getTaskMode). Provider state holds the FOCUSED
	// task's mode, which a background subagent or a delegated child does not share.
	getTaskMode(): Promise<string>
	abortTask(isAbandoned?: boolean): Promise<void>
	combineMessages(messages: ClineMessage[]): ClineMessage[]

	// Deferred-tool loading state (Phase 4 of ai_plans/archive/undated/deferred-tool-loading.md)
	materializedDeferredTools: Set<string>
	deferredToolDirectory: Map<string, import("openai").default.Chat.ChatCompletionTool>
}

/**
 * Stack item for the recursive request loop
 */
interface StackItem {
	userContent: Anthropic.Messages.ContentBlockParam[]
	includeFileDetails: boolean
	retryAttempt?: number
	// How many of the retryAttempt retries were for HTTP 429, which a
	// background task does not count toward UNATTENDED_MAX_API_RETRIES.
	rateLimitRetries?: number
	// The failure this item automatically retries (see isRepeatedBadRequest).
	previousError?: unknown
	userMessageWasRemoved?: boolean
}

/**
 * Race an async iterator's next() against an AbortSignal.
 *
 * AP-5: Every call adds `{ once: true }` to addEventListener AND removes the
 * listener in a `finally` block, so the listener is gone as soon as the chunk
 * resolves. Without this, thousands of listeners accumulate on one AbortSignal
 * during long generations → MaxListenersExceededWarning + GC pressure.
 *
 * Exported for unit testing (the closure inside processStream is not
 * directly testable).
 */
export async function raceNextChunkWithAbort<T>(
	iterator: AsyncIterator<T>,
	signal: AbortSignal,
	idleTimeoutMs?: number,
): Promise<IteratorResult<T>> {
	const nextPromise = iterator.next()

	if (signal.aborted) {
		// Already aborted — reject immediately, no listener to leak
		throw new Error("Request cancelled by user")
	}

	const onAbort = () => {
		rejectRef(new Error("Request cancelled by user"))
	}

	let rejectRef: (error: Error) => void
	let idleTimer: ReturnType<typeof setTimeout> | undefined
	const abortPromise = new Promise<never>((_, reject) => {
		rejectRef = reject
		signal.addEventListener("abort", onAbort, { once: true })
		if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
			idleTimer = setTimeout(() => reject(new StreamIdleTimeoutError(idleTimeoutMs)), idleTimeoutMs)
		}
	})

	try {
		return await Promise.race([nextPromise, abortPromise])
	} finally {
		signal.removeEventListener("abort", onAbort)
		clearTimeout(idleTimer)
	}
}

/**
 * The provider sent nothing for longer than the API request timeout while a stream was open. Raised by
 * {@link raceNextChunkWithAbort}; the stream loop closes the HTTP request and retries like any other stream
 * failure, instead of waiting on a dead connection until the user presses Stop.
 */
export class StreamIdleTimeoutError extends Error {
	constructor(readonly idleTimeoutMs: number) {
		super(`The provider sent no data for ${Math.round(idleTimeoutMs / 1000)} seconds; the stream was closed.`)
		this.name = "StreamIdleTimeoutError"
	}
}

/**
 * Errors that reach handleStreamError as loop control, not as an API failure: the user's
 * stop at the auto-approval limit, a declined retry and the background-task endings
 * RetryHandler throws after it has already seen (and the first-chunk path reported) the
 * underlying API error.
 */
function isLoopControlError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false
	}
	return (
		error.message === AUTO_APPROVAL_LIMIT_MESSAGE ||
		error.name === "ApiRetryDeclinedError" ||
		error.name === "BackgroundRetriesExhaustedError"
	)
}

/**
 * TaskApiLoop handles the API request loop orchestration for Task.
 * This includes the main request loop, API request generation, and retry logic.
 */
export class TaskApiLoop {
	// Delegate API request building to ApiRequestBuilder
	private readonly apiRequestBuilder: ApiRequestBuilder
	// Delegate retry/backoff logic to RetryHandler
	private readonly retryHandler: RetryHandler
	// The tool names the last request let the model call. The retry of an empty
	// answer names them (formatResponse.emptyResponseRetryNote): they are the set
	// the server checked the dropped call against, and remembering them avoids a
	// second buildToolsArray, which rewrites the deferred-tool directory. The mode
	// they were built for is kept too: after a mode switch the names are stale.
	private lastRequestToolNames: string[] = []
	private lastRequestToolsMode: string | undefined
	// performance.now() when the last request went to the provider (each retry restarts it).
	private requestSentAt = 0
	// A background task got the "change course" hint for its current run of
	// mistakes (see handleBackgroundMistakeLimit). Cleared once the run ends.
	private backgroundMistakeHintSent = false
	// The mode's request budget (ModeConfig.maxRequests) is counted since the
	// task entered its current mode or last got a message from the user; see
	// restartModeBudget and handleModeRequestBudget.
	private budgetRequests = 0
	private budgetReminderSent = false

	/**
	 * The access object IS the owning Task (Task.ts constructs this class with
	 * `this`), and a few callees (checkpoints, environment details, presentAssistantMessage) still take the whole
	 * Task. One typed cast here replaces an `as any` at each call site.
	 */
	private get task(): Task {
		return this.access as unknown as Task
	}

	constructor(private readonly access: TaskApiLoopAccess) {
		// Create the ApiRequestBuilder with a compatible access interface
		this.apiRequestBuilder = new ApiRequestBuilder({
			taskId: access.taskId,
			instanceId: access.instanceId,
			isBackground: access.isBackground,
			parentTaskId: access.parentTaskId,
			// A getter, so each request reads the task's CURRENT profile:
			// Task.updateApiConfiguration replaces the object on a profile switch.
			// The builder reads it only for the compact flag (system prompt, tools).
			get apiConfiguration() {
				return access.apiConfiguration
			},
			// A getter too: Task.updateApiConfiguration also replaces the handler.
			get api() {
				return access.api
			},
			// A getter: the task replaces its history array (resume, overwrite).
			get apiConversationHistory() {
				return access.apiConversationHistory
			},
			microcompactedIds: access.microcompactedIds,
			providerRef: access.providerRef,
			cwd: access.cwd,
			contextManager: access.contextManager,
			// A getter, so each request reads the Task's current controller
			// (the Task clears it on dispose) instead of a construction-time copy.
			get rooIgnoreController() {
				return access.rooIgnoreController
			},
			getTokenUsage: access.getTokenUsage,
			getTaskMode: () => access.getTaskMode(),
			emit: access.emit,
			materializedDeferredTools: access.materializedDeferredTools,
			deferredToolDirectory: access.deferredToolDirectory,
		})
		// Create the RetryHandler with a compatible access interface
		this.retryHandler = new RetryHandler({
			taskId: access.taskId,
			instanceId: access.instanceId,
			// Read live: a copy taken here stays false, so the backoff countdown
			// would never see an abort (it ended only because say() throws on an
			// aborted task). An uncapped 429 backoff must stop on abort.
			get abort() {
				return access.abort
			},
			// Read live: specs and callers flip isBackground after the loop is
			// constructed, and the fail-fast/capped-retry decisions must see it.
			get isBackground() {
				return access.isBackground
			},
			// Both are written by RetryHandler when it ends a background task
			// on an API error (endBackgroundTaskOnApiError); pass the access
			// members so the writes land on the Task.
			get apiFailureMessage() {
				return access.apiFailureMessage
			},
			set apiFailureMessage(value: string | undefined) {
				access.apiFailureMessage = value
			},
			get abortReason() {
				return access.abortReason
			},
			set abortReason(value: ClineApiReqCancelReason | undefined) {
				access.abortReason = value
			},
			// Read live so mid-task profile switches stay fresh inside RetryHandler.
			get apiConfiguration() {
				return access.apiConfiguration
			},
			get api() {
				return access.api
			},
			contextManager: access.contextManager,
			providerRef: access.providerRef,
			askSay: access.askSay,
			abortTask: (isAbandoned?: boolean) => access.abortTask(isAbandoned),
		})
	}

	/**
	 * Initiates the main task loop that drives recursive API requests.
	 * This is the entry point for task execution.
	 */
	async initiateTaskLoop(userContent: Anthropic.Messages.ContentBlockParam[]): Promise<void> {
		// Kicks off the checkpoints initialization process in the background.
		const { getCheckpointService } = await import("../checkpoints")
		getCheckpointService(this.task)

		let nextUserContent = userContent
		let includeFileDetails = true

		this.access.emit(TumbleCodeEventName.TaskStarted)

		while (!this.access.abort) {
			const didEndLoop = await this.recursivelyMakeClineRequests(nextUserContent, includeFileDetails)
			includeFileDetails = false // We only need file details the first time.

			// The way this agentic loop works is that cline will be given a
			// task that he then calls tools to complete. Unless there's an
			// attempt_completion call, we keep responding back to him with his
			// tool's responses until he either attempt_completion or does not
			// use anymore tools. If he does not use anymore tools, we ask him
			// to consider if he's completed the task and then call
			// attempt_completion, otherwise proceed with completing the task.
			// There is a MAX_REQUESTS_PER_TASK limit to prevent infinite
			// requests, but Cline is prompted to finish the task as efficiently
			// as he can.

			if (didEndLoop) {
				// For now a task never 'completes'. This will only happen if
				// the user hits max requests and denies resetting the count.
				break
			} else {
				nextUserContent = [{ type: "text", text: formatResponse.noToolsUsed() }]
			}
		}
	}

	/**
	 * The main API request loop using stack-based iteration.
	 * This replaces recursive calls with an explicit stack for better control flow.
	 */
	async recursivelyMakeClineRequests(
		userContent: Anthropic.Messages.ContentBlockParam[],
		includeFileDetails: boolean = false,
	): Promise<boolean> {
		const stack: StackItem[] = [{ userContent, includeFileDetails, retryAttempt: 0 }]

		// Memory recall prefetch: fire once per user turn (the prompt is
		// invariant across iterations). Non-blocking; the consume point in
		// executeApiRequestCycle polls the settled handle. The prefetch reads
		// the last non-meta user message text from clineMessages; single-word
		// prompts and the session byte cap are skipped inside the coordinator.
		if (this.access.memoryCoordinator) {
			this.access.memoryCoordinator.startPrefetch(
				this.access.clineMessages as unknown as import("../memory/prefetch").PrefetchMessage[],
				this.access.currentRequestAbortController,
			)
		}

		while (stack.length > 0) {
			const currentItem = stack.pop()!
			const currentUserContent = currentItem.userContent
			const currentIncludeFileDetails = currentItem.includeFileDetails

			if (this.access.abort) {
				throw new Error(
					`[TumbleCode#recursivelyMakeRooRequests] task ${this.access.taskId}.${this.access.instanceId} aborted`,
				)
			}

			// Handle consecutive mistake limit. A background task has no turn
			// cap: being stuck on mistakes is what ends it.
			if (this.access.isBackground) {
				if (await this.handleBackgroundMistakeLimit(currentUserContent)) {
					return true
				}
			} else {
				await this.handleConsecutiveMistakeLimit(currentUserContent)
			}
			// A retry continues the turn: the model has not seen the errors of the failed request.
			if (!currentItem.retryAttempt) {
				this.access.mistakesBeforeTurn = this.access.consecutiveMistakeCount
			}

			// Prepare and execute the API request. With the debug setting on,
			// log the host-side work the cycle caused (CORE-R7 step 1).
			const countersBefore = perfCounters.isEnabled() ? perfCounters.snapshot() : undefined
			let result: "continue" | "return_true" | "return_false"
			try {
				result = await this.executeApiRequestCycle(
					currentItem,
					currentUserContent,
					currentIncludeFileDetails,
					stack,
				)
			} finally {
				if (countersBefore) {
					const delta = diffPerfCounters(countersBefore, perfCounters.snapshot())
					logger.debug(`[perf] task ${this.access.taskId} request cycle: ${formatPerfCounters(delta)}`)
				}
			}

			if (result === "continue") {
				continue
			}

			if (result === "return_true") {
				return true
			}

			// return_false - normal exit
			return false
		}

		// If we exit the while loop normally (stack is empty), return false
		return false
	}

	/** Telemetry of a task that reached its consecutive mistake limit. */
	private reportMistakeLimitReached(limit: number): void {
		TelemetryService.instance.capture(TelemetryEventName.CONSECUTIVE_MISTAKE_ERROR, {
			taskId: this.access.taskId,
		})
		reportMistakeLimit(this.task, {
			limit,
			lastToolName: this.access.lastToolErrorName,
		})
		TelemetryService.instance.captureException(
			new ConsecutiveMistakeError(
				`Task reached consecutive mistake limit (${limit})`,
				this.access.taskId,
				this.access.consecutiveMistakeCount,
				limit,
				"no_tools_used",
				this.access.apiConfiguration.apiProvider,
				getModelId(this.access.apiConfiguration),
			),
		)
	}

	/**
	 * The mistake limit of a background task (parallel subagent), which has
	 * nobody to ask. At the limit the model gets one hint to change course; at
	 * twice the limit, with no successful tool call in between (a success
	 * resets the count, except a read_file after a failed edit), the task is
	 * stopped as stuck. The limit is
	 * Task#effectiveMistakeLimit, never 0 here. Returns true when the task was stopped.
	 */
	private async handleBackgroundMistakeLimit(
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
	): Promise<boolean> {
		const limit = this.access.effectiveMistakeLimit
		const count = this.access.consecutiveMistakeCount
		if (count < limit) {
			this.backgroundMistakeHintSent = false
			return false
		}
		const failedToolName = this.access.lastToolErrorName
		if (count >= limit * 2 && this.backgroundMistakeHintSent) {
			await this.access.stopBackgroundTask(
				"stuck",
				`It made ${count} mistakes in a row` +
					(failedToolName ? ` (last failing tool: ${failedToolName})` : "") +
					", even after a hint to change course.",
			)
			return true
		}
		if (!this.backgroundMistakeHintSent) {
			this.reportMistakeLimitReached(limit)
			this.backgroundMistakeHintSent = true
			currentUserContent.push({
				type: "text",
				text: formatResponse.tooManyMistakes(
					`You made ${count} mistakes in a row. Change your approach now: check the tool's ` +
						"parameters, or use a different tool. If you cannot go on, call attempt_completion " +
						"and say what is done and what is left. More mistakes in a row will stop this task.",
					failedToolName,
				),
			})
		}
		return false
	}

	/**
	 * Start the mode's request budget over. Task calls it on a mode switch and
	 * on every message from the user, so the budget bounds one assignment
	 * (one council round, one answer), not the task's whole life in the mode.
	 */
	restartModeBudget(): void {
		this.budgetRequests = 0
		this.budgetReminderSent = false
	}

	/**
	 * The request budget of the task's mode (ModeConfig.maxRequests). The
	 * request after the budget carries one reminder to finish; a task still
	 * going MODE_BUDGET_GRACE_REQUESTS requests later is stopped. A background
	 * task returns to its fan-out parent with abortReason "budget"; a
	 * foreground task shows the reason and is aborted. Retries of a failed
	 * request are not counted. Returns true when the task was stopped.
	 */
	private async handleModeRequestBudget(
		state: ProviderState | undefined,
		currentItem: StackItem,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
	): Promise<boolean> {
		if ((currentItem.retryAttempt ?? 0) > 0) {
			return false
		}
		const mode = await this.access.getTaskMode()
		this.budgetRequests++
		const budget = getModeBySlug(mode, state?.customModes)?.maxRequests
		if (budget === undefined || this.budgetRequests <= budget) {
			return false
		}
		if (this.budgetRequests > budget + MODE_BUDGET_GRACE_REQUESTS) {
			const message = `It used its budget of ${budget} requests in ${mode} mode and went on after a reminder to finish.`
			if (this.access.isBackground) {
				await this.access.stopBackgroundTask("budget", message)
			} else {
				await this.access.askSay.say("error", `Task stopped: ${message}`)
				this.access.abortReason = "budget"
				await this.access.abortTask()
			}
			return true
		}
		if (!this.budgetReminderSent) {
			this.budgetReminderSent = true
			currentUserContent.push({
				type: "text",
				text:
					`You have used your budget of ${budget} requests in this mode. Finish now: call ` +
					"attempt_completion with what you have and say what is left unchecked. " +
					`This task stops after ${MODE_BUDGET_GRACE_REQUESTS} more requests.`,
			})
		}
		return false
	}

	/**
	 * A delegated task (`new_task` child or subagent) continues on a fresh context instead of a
	 * condensed one. Past `subtaskContextReminderPercent` of the model's window it is told once to
	 * hand its work over; past `subtaskContextStopPercent` it returns to its parent
	 * (Task#handOverAtContextLimit). The size is the last request's, with what microcompaction
	 * stripped added back, as the condense gate reads it. A task the user started keeps the whole
	 * window. Returns true when the task was stopped.
	 */
	private async handleSubtaskContextLimit(
		state: ProviderState | undefined,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
	): Promise<boolean> {
		if (taskOrigin(this.access) === "user") {
			return false
		}
		const reminderPercent = state?.subtaskContextReminderPercent ?? SETTINGS_DEFAULTS.subtaskContextReminderPercent
		const stopPercent = state?.subtaskContextStopPercent ?? SETTINGS_DEFAULTS.subtaskContextStopPercent
		const contextTokens = this.access.getTokenUsage().contextTokens + this.access.microcompactStrippedTokens
		const usedPercent = (contextTokens / this.access.api.getModel().info.contextWindow) * 100
		if (usedPercent >= stopPercent) {
			this.access.contextHandoff = true
			await this.access.handOverAtContextLimit(
				`Its context window was ${Math.round(usedPercent)}% full, so it handed its work over.`,
			)
			return true
		}
		if (usedPercent >= reminderPercent && !this.access.contextHandoff) {
			this.access.contextHandoff = true
			currentUserContent.push({
				type: "text",
				text:
					`Your context window is ${Math.round(usedPercent)}% full. This subtask stops at ${stopPercent}%, ` +
					"and a new subtask will continue your work. Finish the step you are on, then call " +
					"attempt_completion with a handoff report: what is done (files, commits, test results), the " +
					"state of the work, and every item still open, each written so a new subtask can do it " +
					"without this conversation.",
			})
		}
		return false
	}

	/**
	 * Handle consecutive mistake limit check and user feedback
	 */
	private async handleConsecutiveMistakeLimit(
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
	): Promise<void> {
		if (
			this.access.consecutiveMistakeLimit > 0 &&
			this.access.consecutiveMistakeCount >= this.access.consecutiveMistakeLimit
		) {
			this.reportMistakeLimitReached(this.access.consecutiveMistakeLimit)

			const { response, text, images } = await this.access.askSay.ask(
				"mistake_limit_reached",
				t("common:errors.mistake_limit_guidance"),
			)

			if (response === "messageResponse") {
				// Only when the counter grew from failing tool calls. On a no-tool-used turn
				// `lastToolErrorName` was cleared, so no example is attached and the model reads
				// the plain guidance instead of being nudged to re-call a tool that worked.
				const failedToolName = this.access.lastToolErrorName

				currentUserContent.push(
					...[
						{ type: "text" as const, text: formatResponse.tooManyMistakes(text, failedToolName) },
						...formatResponse.imageBlocks(images),
					],
				)

				await this.access.askSay.say("user_feedback", text, images)
			}

			this.access.consecutiveMistakeCount = 0
			this.access.lastToolErrorName = undefined
		}
	}

	/**
	 * Execute a single API request cycle including stream processing and error handling.
	 * Returns 'continue' to continue the loop, 'return_true' to return true, or 'return_false' to return false.
	 */
	private async executeApiRequestCycle(
		currentItem: StackItem,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
		currentIncludeFileDetails: boolean,
		stack: StackItem[],
	): Promise<"continue" | "return_true" | "return_false"> {
		// Determine API protocol
		const modelId = getModelId(this.access.apiConfiguration)
		const apiProvider = this.access.apiConfiguration.apiProvider
		const apiProtocol = getApiProtocol(
			apiProvider && !isRetiredProvider(apiProvider) ? apiProvider : undefined,
			modelId,
		)

		// P5: the ONE state snapshot for this request cycle, taken before
		// anything consumes it. Every stable-state consumer below (the
		// rate-limit wait, mentions, environment details, the request
		// generator, the system-prompt builder, the tools array) receives
		// this object instead of re-reading the provider; only the volatile
		// decisions (post-stream retry paths, asks, abort) still read live.
		// Rebuilt once when the cycle itself mutates provider state (the
		// slash-command mode switch in prepareUserContent).
		const provider = this.access.providerRef.deref()
		let cycleState = provider ? await provider.getState() : undefined

		if (await this.handleModeRequestBudget(cycleState, currentItem, currentUserContent)) {
			return "return_true"
		}
		if (await this.handleSubtaskContextLimit(cycleState, currentUserContent)) {
			return "return_true"
		}

		// Respect provider rate limiting. The wait only reads
		// `rateLimitSeconds` — cycle-stable — so it takes the snapshot.
		// When the countdown actually waited, re-snapshot afterwards:
		// pre-P5 the cycle's state read ran after this wait, and settings
		// changed during a long countdown must still be seen.
		const rateLimitWaited = await this.retryHandler.maybeWaitForProviderRateLimit(
			currentItem.retryAttempt ?? 0,
			cycleState,
		)
		if (rateLimitWaited > 0) {
			cycleState = (await provider?.getState()) ?? cycleState
		}
		setLastGlobalApiRequestTime(performance.now())

		await this.access.askSay.say(
			"api_req_started",
			JSON.stringify({
				apiProtocol,
			} satisfies ClineApiReqInfo),
		)

		// Process user content mentions and environment details
		const prepared = await this.prepareUserContent(
			cycleState,
			currentUserContent,
			currentIncludeFileDetails,
			currentItem,
		)
		cycleState = prepared.cycleState
		const { finalUserContent, shouldAddUserMessage } = prepared

		// Memory recall consume: if the prefetch has settled and hasn't been
		// consumed yet this turn, inject the surfaced memories as hidden
		// <system-reminder> text blocks into the user content that goes to the
		// API. Non-blocking — only `await`s an already-settled promise. The
		// consume-once guard (consumedOnIteration) prevents re-injection across
		// iterations; filterDuplicateMemoryAttachments dedups against files the
		// model already read/wrote.
		if (this.access.memoryCoordinator && shouldAddUserMessage) {
			this.access.apiLoopIteration = (this.access.apiLoopIteration ?? 0) + 1
			const memoryBlocks = await this.access.memoryCoordinator.consumePrefetch(this.access.apiLoopIteration)
			if (memoryBlocks.length > 0) {
				finalUserContent.push(...memoryBlocks)
			}
		}

		// Add user message to history if needed
		if (shouldAddUserMessage) {
			await this.access.history.addToApiConversationHistory({ role: "user", content: finalUserContent })
			TelemetryService.instance.capture(TelemetryEventName.TASK_CONVERSATION_MESSAGE, {
				taskId: this.access.taskId,
				source: "user",
			})
		}

		const lastApiReqIndex = findLastIndex(this.access.clineMessages, (m) => m.say === "api_req_started")

		try {
			// Reset streaming state
			await this.access.streamProcessor.resetStreamingState()
			this.access.toolRepetitionDetector.startTurn()

			const streamModelInfo = this.access.cachedStreamingModel!.info
			const updateApiReqMsg = this.access.streamProcessor.createUpdateApiReqMsgFn(
				lastApiReqIndex,
				streamModelInfo,
			)
			const abortStream = this.access.streamProcessor.createAbortStreamFn(lastApiReqIndex, updateApiReqMsg)

			// Create API stream
			const stream = this.attemptApiRequest(currentItem.retryAttempt ?? 0, {
				skipProviderRateLimit: true,
				previousError: currentItem.previousError,
				cycleState,
			})
			this.access.isStreaming = true

			try {
				// Process the stream
				const streamResult = await this.processStream(
					stream,
					abortStream,
					updateApiReqMsg,
					lastApiReqIndex,
					streamModelInfo,
					currentItem,
					currentUserContent,
					stack,
				)

				return streamResult
			} finally {
				this.access.isStreaming = false
				this.access.currentRequestAbortController = undefined
			}
		} catch (error) {
			// Reachable when processStream rejects outside its own error
			// handling: an aborted ask, or resetStreamingState failing on IO.
			logger.error(`[Task#${this.access.taskId}] API request cycle failed:`, error)
			return "return_true"
		}
	}

	/**
	 * Prepare user content including mentions and environment details.
	 * Returns the (possibly refreshed) cycle state: a slash-command mode
	 * switch mutates provider state, and the request build must see the
	 * post-switch state (pinned by build-tools-slim-toolset.spec.ts).
	 */
	private async prepareUserContent(
		cycleState: ProviderState | undefined,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
		currentIncludeFileDetails: boolean,
		currentItem: StackItem,
	): Promise<{
		finalUserContent: Anthropic.Messages.ContentBlockParam[]
		shouldAddUserMessage: boolean
		cycleState: ProviderState | undefined
	}> {
		let state = cycleState
		const provider = this.access.providerRef.deref()
		const showRooIgnoredFiles = state?.showRooIgnoredFiles ?? SETTINGS_DEFAULTS.showRooIgnoredFiles
		const includeDiagnosticMessages =
			state?.includeDiagnosticMessages ?? SETTINGS_DEFAULTS.includeDiagnosticMessages
		const maxDiagnosticMessages = state?.maxDiagnosticMessages ?? SETTINGS_DEFAULTS.maxDiagnosticMessages
		const currentMode = await this.access.getTaskMode()

		const { content: parsedUserContent, mode: slashCommandMode } = await processUserContentMentions({
			userContent: currentUserContent,
			cwd: this.access.cwd,
			fileContextTracker: this.access.fileContextTracker,
			rooIgnoreController: this.access.rooIgnoreController,
			showRooIgnoredFiles,
			includeDiagnosticMessages,
			maxDiagnosticMessages,
			skillsManager: provider?.getSkillsManager(),
			currentMode,
		})

		// Switch mode if specified in a slash command's frontmatter. This is the
		// one mid-cycle writer of provider state: after it the cycle snapshot
		// is stale, so re-snapshot (P5 refresh rule).
		if (slashCommandMode) {
			const provider = this.access.providerRef.deref()
			if (provider) {
				const targetMode = getModeBySlug(slashCommandMode, state?.customModes)
				if (targetMode) {
					await provider.handleModeSwitch(slashCommandMode)
					state = (await provider.getState()) ?? state
				}
			}
		}

		const environmentDetails = await getEnvironmentDetails(this.task, currentIncludeFileDetails, state)

		const finalUserContent = [
			...withoutEnvironmentDetails(parsedUserContent),
			{ type: "text" as const, text: environmentDetails },
		]

		const isEmptyUserContent = currentUserContent.length === 0
		const shouldAddUserMessage: boolean =
			((currentItem.retryAttempt ?? 0) === 0 && !isEmptyUserContent) ||
			(currentItem.userMessageWasRemoved ?? false)

		return { finalUserContent, shouldAddUserMessage, cycleState: state }
	}

	/**
	 * Process the API response stream and handle chunks
	 */
	private async processStream(
		stream: ApiStream,
		abortStream: AbortStreamFn,
		updateApiReqMsg: UpdateApiReqMsgFn,
		lastApiReqIndex: number,
		streamModelInfo: ModelInfo,
		currentItem: StackItem,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
		stack: StackItem[],
	): Promise<"continue" | "return_true" | "return_false"> {
		const iterator = stream[Symbol.asyncIterator]()

		// Helper to race iterator.next() with abort signal.
		// AP-5: delegates to the exported raceNextChunkWithAbort so the listener
		// cleanup logic is unit-testable without going through the full loop.
		// R5: a stream that goes silent for longer than the API request timeout is treated as failed. The
		// provider SDKs time out only the wait for the response headers (or, like @google/genai, the whole
		// response), so without this a dropped connection mid-answer waited until the user pressed Stop.
		const idleTimeoutMs = getApiRequestTimeout()
		const nextChunkWithAbort = async () => {
			const controller = this.access.currentRequestAbortController
			if (!controller) {
				return iterator.next()
			}
			try {
				return await raceNextChunkWithAbort(iterator, controller.signal, idleTimeoutMs)
			} catch (error) {
				if (error instanceof StreamIdleTimeoutError) {
					// Close the HTTP request too; the error then takes the normal stream-failure path.
					controller.abort()
				}
				throw error
			}
		}

		try {
			// F3: process the current chunk BEFORE reading the next one. The old loop read ahead
			// (a leftover from the manual-iterator rewrite in #6122, which needed the captured
			// look-ahead item to seed the background usage drain), so every chunk sat unread in a
			// local until the next one arrived and the user saw each piece of text one chunk late
			// — the last piece only when the stream ended. Nothing depends on the look-ahead:
			// the drain starts after the loop exits and must receive { done: true } because the
			// loop owns the iterator until then, and the break conditions below read state set by
			// processing the current chunk (this.access.abort / didRejectTool / didAlreadyUseTool),
			// not the next one. With the read last, a break also no longer pays for one more
			// iterator.next() that its result would throw away.
			let item = await nextChunkWithAbort()
			while (!item.done) {
				const chunk = item.value
				if (!chunk) {
					// Sometimes chunk is undefined, no idea that can cause
					// it, but this workaround seems to fix it.
					item = await nextChunkWithAbort()
					continue
				}

				this.access.streamProcessor.processChunk(chunk, streamModelInfo)

				if (this.access.abort) {
					logger.debug(`aborting stream, this.abandoned = ${this.access.abandoned}`)

					if (!this.access.abandoned) {
						await abortStream("user_cancelled")
					}
					break
				}

				if (this.access.didRejectTool) {
					this.access.streamProcessor.appendAssistantMessage("\n\n[Response interrupted by user feedback]")
					break
				}

				if (this.access.didAlreadyUseTool) {
					this.access.streamProcessor.appendAssistantMessage(
						"\n\n[Response interrupted by a tool use result. Only one tool may be used at a time and should be placed at the end of the message.]",
					)
					break
				}

				item = await nextChunkWithAbort()
			}

			// Handle background usage drain
			await this.handleBackgroundUsageDrain(lastApiReqIndex, streamModelInfo, iterator, item, updateApiReqMsg)

			// Check for abort after stream
			if (this.access.abort || this.access.abandoned) {
				throw new Error(
					`[TumbleCode#recursivelyMakeRooRequests] task ${this.access.taskId}.${this.access.instanceId} aborted`,
				)
			}

			// Finalize stream and process results
			return await this.finalizeStreamAndProcessResults(currentItem, currentUserContent, stack, abortStream)
		} catch (error) {
			// Handle stream errors
			return this.handleStreamError(error, abortStream, currentItem, currentUserContent, stack)
		}
	}

	/**
	 * Handle background usage drain
	 */
	private async handleBackgroundUsageDrain(
		lastApiReqIndex: number,
		streamModelInfo: ModelInfo,
		iterator: AsyncGenerator<ApiStreamChunk>,
		item: IteratorResult<ApiStreamChunk>,
		// The background drain only updates the api_req message with the final
		// token/cost figures — it must be handed `updateApiReqMsg`, NOT `abortStream`.
		// Passing `abortStream` here caused `captureUsageData` to abort the stream
		// (reverting any in-progress diff edit) after every successful request,
		// which stranded freshly-written files as dirty buffers. See
		// ai_plans/archive/2026-06/2026-06-04_fix-diff-view-already-open-dirty-save.md.
		updateApiReqMsg: UpdateApiReqMsgFn,
	): Promise<void> {
		// Create a copy of current token values to avoid race conditions
		const currentTokens = {
			input: this.access.streamProcessor.inputTokens,
			output: this.access.streamProcessor.outputTokens,
			cacheWrite: this.access.streamProcessor.cacheWriteTokens,
			cacheRead: this.access.streamProcessor.cacheReadTokens,
			total: this.access.streamProcessor.totalCost,
		}

		const drainStreamInBackgroundToFindAllUsage = this.access.streamProcessor.createBackgroundUsageDrain(
			lastApiReqIndex,
			currentTokens,
			streamModelInfo,
			iterator,
			item,
			updateApiReqMsg,
			this.requestSentAt,
		)

		drainStreamInBackgroundToFindAllUsage(lastApiReqIndex).catch((error) => {
			logger.error("Background usage collection failed:", error)
		})
	}

	/**
	 * Finalize stream and process results
	 */
	private async finalizeStreamAndProcessResults(
		currentItem: StackItem,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
		stack: StackItem[],
		abortStream: AbortStreamFn,
	): Promise<"continue" | "return_true" | "return_false"> {
		// Finalize the stream
		await this.access.streamProcessor.finalizeStream()

		// Save assistant message to API history BEFORE executing tools
		await this.access.streamProcessor.assembleAndSaveAssistantMessage()

		// The request and its complete answer; how the tool calls went follows below.
		completeExchange(this.task)

		// Present any partial blocks
		if (this.access.streamProcessor.partialBlocks.length > 0) {
			presentAssistantMessage(this.task)
		}

		const hasTextContent = this.access.streamProcessor.assistantMessage.length > 0
		const hasToolUses = this.access.assistantMessageContent.some(
			(block) => block.type === "tool_use" || block.type === "mcp_tool_use",
		)

		if (hasTextContent || hasToolUses) {
			// The abort term matters: a task aborted while a tool is still running (for example during its
			// approval ask) never sets userMessageContentReady, and this wait would poll forever.
			await pWaitFor(() => this.access.userMessageContentReady || this.access.abort)

			if (this.access.abort) {
				return "return_true"
			}

			finishExchangeTurn(this.task)

			// An oversized result is spilled to disk asynchronously and only swaps
			// in its preview once the artifact exists; settle that before the
			// results are snapshotted for the next request.
			await this.access.settlePendingToolResultSpills()

			const didToolUse = this.access.assistantMessageContent.some(
				(block) => block.type === "tool_use" || block.type === "mcp_tool_use",
			)

			if (!didToolUse) {
				// A text-only response is treated as the completion result unless
				// the task still has pending todos: it runs through the real
				// attempt_completion tool (so delegation gates and the
				// completion ask flow behave identically) instead of paying a
				// full extra turn on a noToolsUsed retry that only regenerates
				// the same answer. With pending todos the retry stays, a weak
				// model narrating mid-task must not complete the task by
				// accident. See
				// ai_plans/archive/2026-07/2026-07-12_glm-agent-loop-efficiency-implementation.md (WS-5)
				// and ai_plans/archive/2026-09/2026-09-10_text-completion-single-result.md.
				// While background subagents run, a text-only turn is the model
				// answering the user, not the end of the task: skip the
				// completion fallback and remind it to collect the results.
				const subagentsReminder = this.backgroundSubagentsReminder()
				const fallback = subagentsReminder ? "skipped" : await this.tryTextCompletionFallback()

				if (fallback === "completed") {
					// Same downstream flow as an accepted attempt_completion:
					// nothing to send back, the loop drains naturally.
					return "continue"
				}

				if (fallback === "skipped") {
					// Increment consecutive no-tool-use counter
					this.access.consecutiveNoToolUseCount++

					// This turn's mistake is "no tool at all", not a failing tool call. Drop the
					// remembered tool so the mistake-limit guidance does not hand back an example
					// for a tool that had actually succeeded.
					this.access.lastToolErrorName = undefined

					if (this.access.consecutiveNoToolUseCount >= 2) {
						reportEmptyResponse(this.task, "no_tool_call", currentItem.retryAttempt)
						await this.access.askSay.say("error", "MODEL_NO_TOOLS_USED")
						this.access.consecutiveMistakeCount++
					}

					this.access.userMessageContent.push({
						type: "text",
						text: subagentsReminder ?? formatResponse.noToolsUsed(),
					})
				}
				// "feedback": the user's completion feedback is already in
				// userMessageContent and continues the conversation below.
			} else {
				this.access.consecutiveNoToolUseCount = 0
			}

			// Push to stack if there's content or paused
			if (this.access.userMessageContent.length > 0 || this.access.isPaused) {
				stack.push({
					userContent: [...this.access.userMessageContent],
					includeFileDetails: false,
				})

				await new Promise((resolve) => setImmediate(resolve))
			}

			return "continue"
		} else {
			// No assistant response - handle error
			return this.handleEmptyAssistantResponse(currentItem, currentUserContent, stack)
		}
	}

	/**
	 * The reminder a text-only turn gets while the task has background
	 * subagents running or results it has not read; undefined otherwise.
	 */
	private backgroundSubagentsReminder(): string | undefined {
		const subagents = this.access.providerRef.deref()?.backgroundSubagents
		if (!subagents?.hasWork(this.access.taskId)) {
			return undefined
		}
		const running = subagents.running(this.access.taskId).length
		const unread = subagents.unreadCount(this.access.taskId)
		return (
			`The user can read your message. Your subagents are not done: ${running} still running, ` +
			`${unread} result(s) not read yet. Call wait_for_subagents to collect their results. ` +
			"Do not call attempt_completion before every subagent has reported."
		)
	}

	/**
	 * Treat a text-only assistant response as the completion result.
	 *
	 * Runs the REAL AttemptCompletionTool so the delegation gates (subtask →
	 * parent return, cancel races, re-attach evidence) and the completion ask
	 * flow behave exactly as if the model had called attempt_completion with
	 * this text. The text is already on screen as this turn's trailing `text`
	 * say, so that message is relabelled as the `completion_result` in place
	 * (same ts) rather than said a second time: the user sees one result
	 * block, not the same answer twice. Returns:
	 * - "completed": completion flow ran; nothing to send back to the model
	 * - "feedback": user answered the completion ask with feedback (already
	 *   pushed to userMessageContent as plain text: there is no tool_use id
	 *   to attach a tool_result to)
	 * - "skipped": guards failed; caller falls back to the noToolsUsed retry
	 */
	private async tryTextCompletionFallback(): Promise<"completed" | "feedback" | "skipped"> {
		const task = this.task

		const streamedText = this.access.streamProcessor.assistantMessage.trim()
		if (!streamedText || this.access.isPaused || this.access.abort) {
			return "skipped"
		}

		// Only a `pending` todo blocks: it is work the model itself listed as
		// not yet started, so a text-only turn cannot be the final answer and
		// the noToolsUsed retry remains the right answer. An `in_progress` todo
		// does not block: weak models routinely leave the last item ("deliver
		// the summary to the user") un-ticked while the text IS that delivery,
		// and the retry only makes them regenerate the same answer through
		// attempt_completion (measured over 956 stored tasks, see
		// ai_plans/archive/2026-09/2026-09-10_text-completion-single-result.md).
		const todoList = task.todoList
		if (Array.isArray(todoList) && todoList.some((todo) => todo?.status === "pending")) {
			return "skipped"
		}

		// There is no tool_use block in this turn, so anything the tool would
		// report back (user feedback, tool errors) goes in as plain text.
		const pushToolResult = (content: string | Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam>) => {
			if (typeof content === "string") {
				if (content) {
					this.access.userMessageContent.push({ type: "text", text: content })
				}
			} else if (Array.isArray(content)) {
				this.access.userMessageContent.push(...content)
			}
		}

		try {
			const { attemptCompletionTool } = await import("../tools/AttemptCompletionTool")

			// Passing the relabelled message's own text lets the tool find a
			// finalized completion_result with exactly this text and skip its
			// own say; when nothing was on screen the tool says the result.
			const result = (await this.relabelStreamedTextAsCompletion()) ?? streamedText

			await attemptCompletionTool.execute({ result }, task, {
				askApproval: async () => true,
				handleError: async (action: string, error: Error) => {
					await this.access.askSay.say("error", `Error ${action}: ${error.message}`)
				},
				pushToolResult,
				askFinishSubTaskApproval: async () => {
					const { response } = await this.access.askSay.ask(
						"tool",
						JSON.stringify({ tool: "finishTask" }),
						false,
					)
					return response === "yesButtonClicked"
				},
				toolDescription: () => "attempt_completion (text-only completion fallback)",
			})
		} catch (error) {
			logger.error(
				`[Task#${this.access.taskId}.${this.access.instanceId}] text-completion fallback failed: ${error?.message ?? error}`,
			)
			return "skipped"
		}

		return this.access.userMessageContent.length > 0 ? "feedback" : "completed"
	}

	/**
	 * Relabel this turn's trailing finalized `text` say as the `completion_result`
	 * say, in place. Same ts, so the webview swaps the row instead of appending
	 * one, and the persisted transcript records a single result block.
	 *
	 * Returns the relabelled text, or undefined when this turn has no finalized
	 * text say to merge. The scan stops at this turn's `api_req_started`, so a
	 * text say from an earlier turn is never touched.
	 */
	private async relabelStreamedTextAsCompletion(): Promise<string | undefined> {
		const messages = this.access.clineMessages

		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]

			if (message.type === "say" && message.say === "api_req_started") {
				return undefined
			}

			if (message.type !== "say" || message.say !== "text") {
				continue
			}

			if (message.partial || !message.text?.trim()) {
				return undefined
			}

			message.say = "completion_result"

			// The `text` revision of this ts was already captured for the cloud;
			// forget that so the completion_result revision is captured too (the
			// API upserts by ts, so the row is corrected, not duplicated).
			this.access.cloudSyncedMessageTimestamps.delete(message.ts)

			await this.access.history.saveClineMessages()
			await this.access.history.updateClineMessage(message)

			return message.text
		}

		return undefined
	}

	/**
	 * Handle empty assistant response
	 */
	private async handleEmptyAssistantResponse(
		currentItem: StackItem,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
		stack: StackItem[],
	): Promise<"continue" | "return_true" | "return_false"> {
		this.access.consecutiveNoAssistantMessagesCount++
		// Every empty answer is reported (not only the second one the user sees as an
		// error row): the first is the one whose request explains the failure.
		reportEmptyResponse(this.task, "no_assistant_messages", currentItem.retryAttempt)

		if (this.access.consecutiveNoAssistantMessagesCount >= 2) {
			await this.access.askSay.say("error", "MODEL_NO_ASSISTANT_MESSAGES")
		}

		// Remove the last user message to avoid consecutive user messages
		if (this.access.apiConversationHistory.length > 0) {
			const lastMessage = this.access.apiConversationHistory[this.access.apiConversationHistory.length - 1]
			if (lastMessage.role === "user") {
				this.access.apiConversationHistory.pop()
			}
		}

		const state = await this.access.providerRef.deref()?.getState()

		// A retry with the identical content gets the identical answer: a model that
		// called a tool the server dropped calls it again. Both retry paths send a
		// note naming the callable tools. The user message was popped above, so the
		// retry re-adds it (userMessageWasRemoved) with the note inside.
		const retryUserContent = await this.withEmptyResponseRetryNote(currentUserContent)

		// A background task never asks (its approval policy would approve the
		// api_req_failed ask at once, a retry with no delay): it backs off, and
		// ends after the same number of retries as a failed request.
		if (state?.autoApprovalEnabled || this.access.isBackground) {
			const emptyResponseError = new Error(
				"Unexpected API Response: The language model did not provide any assistant messages. This may indicate an issue with the API or the model's output.",
			)
			const retryAttempt = currentItem.retryAttempt ?? 0
			if (
				(await this.retryHandler.endTaskOnTerminalStreamError(
					emptyResponseError,
					retryAttempt,
					currentItem.rateLimitRetries ?? 0,
				)) === "ended"
			) {
				return "return_true"
			}
			await this.retryHandler.backoffAndAnnounce(retryAttempt, emptyResponseError)

			if (this.access.abort) {
				logger.info(
					`[Task#${this.access.taskId}.${this.access.instanceId}] Task aborted during empty-assistant retry backoff`,
				)
				return "return_true"
			}

			stack.push({
				userContent: retryUserContent,
				includeFileDetails: false,
				retryAttempt: (currentItem.retryAttempt ?? 0) + 1,
				rateLimitRetries: currentItem.rateLimitRetries,
				userMessageWasRemoved: true,
			})

			return "continue"
		} else {
			const { response } = await this.access.askSay.ask(
				"api_req_failed",
				"The model returned no assistant messages. This may indicate an issue with the API or the model's output.",
			)

			if (response === "yesButtonClicked") {
				await this.access.askSay.say("api_req_retried")

				stack.push({
					userContent: retryUserContent,
					includeFileDetails: false,
					retryAttempt: (currentItem.retryAttempt ?? 0) + 1,
					userMessageWasRemoved: true,
				})

				return "continue"
			} else {
				await this.access.history.addToApiConversationHistory({
					role: "user",
					content: currentUserContent,
				})

				await this.access.askSay.say(
					"error",
					"Unexpected API Response: The language model did not provide any assistant messages. This may indicate an issue with the API or the model's output.",
				)

				await this.access.history.addToApiConversationHistory({
					role: "assistant",
					content: [{ type: "text", text: "Failure: I did not provide a response." }],
				})
			}
		}

		return "return_false"
	}

	/**
	 * A copy of `content` ending with one empty-response retry note. The note of an
	 * earlier retry is dropped first, so repeated empty answers never stack notes.
	 * The caller's array is not changed. When the task switched mode since the
	 * empty request, the remembered names belong to the old mode, so the note
	 * leaves them out instead of listing tools the retry may not offer.
	 */
	private async withEmptyResponseRetryNote(
		content: Anthropic.Messages.ContentBlockParam[],
	): Promise<Anthropic.Messages.ContentBlockParam[]> {
		const modeUnchanged = (await this.access.getTaskMode()) === this.lastRequestToolsMode
		const withoutEarlierNote = content.filter(
			(block) => !(block.type === "text" && formatResponse.isEmptyResponseRetryNote(block.text)),
		)

		return [
			...withoutEarlierNote,
			{
				type: "text",
				text: formatResponse.emptyResponseRetryNote(modeUnchanged ? this.lastRequestToolNames : undefined),
			},
		]
	}

	/**
	 * A copy of `content` ending with one control-character tool-args retry hint,
	 * popping the trailing `user` message from history (when present) so the retry
	 * replaces it without creating consecutive user messages or breaking any
	 * preceding `tool_use`/`tool_result` pairing.
	 */
	private prepareControlCharRetryContent(currentUserContent: Anthropic.Messages.ContentBlockParam[]): {
		retryUserContent: Anthropic.Messages.ContentBlockParam[]
		userMessageWasRemoved: boolean
	} {
		const withoutEarlierHint = currentUserContent.filter(
			(block) => !(block.type === "text" && block.text === CONTROL_CHAR_TOOL_ARGS_RETRY_HINT),
		)
		const retryUserContent: Anthropic.Messages.ContentBlockParam[] = [
			...withoutEarlierHint,
			{ type: "text", text: CONTROL_CHAR_TOOL_ARGS_RETRY_HINT },
		]

		let userMessageWasRemoved = false
		if (this.access.apiConversationHistory.length > 0) {
			const lastMessage = this.access.apiConversationHistory[this.access.apiConversationHistory.length - 1]
			if (lastMessage.role === "user") {
				this.access.apiConversationHistory.pop()
				userMessageWasRemoved = true
			}
		}

		return { retryUserContent, userMessageWasRemoved }
	}

	/**
	 * Handle stream errors
	 */
	private async handleStreamError(
		error: unknown,
		abortStream: AbortStreamFn,
		currentItem: StackItem,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
		stack: StackItem[],
	): Promise<"continue" | "return_true" | "return_false"> {
		// Before abortStream: the exchange records the partial answer as it stood. An exchange
		// the first-chunk path already sent is not sent again.
		failExchange(this.task, error, this.access.abort || isLoopControlError(error))
		if (!this.access.abandoned) {
			// Before abortStream: the report reads the partial answer as it stood when the
			// stream failed. An error the first-chunk path already reported is skipped there.
			if (!this.access.abort && !isLoopControlError(error)) {
				reportApiError(this.task, error, currentItem.retryAttempt ?? 0)
			}
			const cancelReason: ClineApiReqCancelReason = this.access.abort ? "user_cancelled" : "streaming_failed"
			const rawErrorMessage = apiErrorDisplayText(error)
			const streamingFailedMessage = this.access.abort
				? undefined
				: `${t("common:interruption.streamTerminatedByProvider")}: ${rawErrorMessage}`

			await abortStream(cancelReason, streamingFailedMessage)

			if (this.access.abort) {
				this.access.abortReason = cancelReason
				await this.access.abortTask()
			} else {
				// Terminal errors (declined retry, background fail-fast,
				// exhausted retries, capped mid-stream retry) end the task;
				// RetryHandler owns the decisions and the task-ending side
				// effects (S3).
				const midStreamAttempt = currentItem.retryAttempt ?? 0
				const midStreamRateLimitRetries = currentItem.rateLimitRetries ?? 0
				const terminal = await this.retryHandler.endTaskOnTerminalStreamError(
					error,
					midStreamAttempt,
					midStreamRateLimitRetries,
					currentItem.previousError,
				)
				if (terminal === "ended") {
					return "return_true"
				}

				const isControlCharError = isControlCharToolArgsError(error)
				const isRepeatedControlCharError =
					isControlCharError && isControlCharToolArgsError(currentItem.previousError)

				// Immediate recurrence of unescaped control characters in JSON tool args
				// won't fix itself via blind auto-retries: stop background tasks cleanly,
				// and ask the user in foreground tasks.
				if (isRepeatedControlCharError && this.access.isBackground) {
					this.access.apiFailureMessage = `Stopped retrying after repeated invalid JSON tool arguments (unescaped control character): ${rawErrorMessage}`
					logger.error(
						`[Task#${this.access.taskId}.${this.access.instanceId}] Background task stopped after repeated control-character tool argument error: ${rawErrorMessage}`,
					)
					this.access.abortReason = "streaming_failed"
					await this.access.abortTask()
					return "return_true"
				}

				logger.error(
					`[Task#${this.access.taskId}.${this.access.instanceId}] Stream failed, will retry: ${streamingFailedMessage}`,
				)

				// 401, 403, 404, a repeated 400, and a repeated control-character tool
				// args error never fix themselves: ask the user instead of retrying,
				// with or without auto-approval (same ask as the first-chunk path in
				// RetryHandler.handleApiRequestError).
				if (
					!isAutoRetryableApiError(error) ||
					isRepeatedBadRequest(error, currentItem.previousError) ||
					isRepeatedControlCharError
				) {
					const { response } = await this.access.askSay.ask("api_req_failed", rawErrorMessage)

					if (response !== "yesButtonClicked") {
						return "return_true"
					}

					await this.access.askSay.say("api_req_retried")
					if (isControlCharError) {
						const { retryUserContent, userMessageWasRemoved } =
							this.prepareControlCharRetryContent(currentUserContent)
						stack.push({
							userContent: retryUserContent,
							includeFileDetails: false,
							retryAttempt: (currentItem.retryAttempt ?? 0) + 1,
							userMessageWasRemoved,
						})
					} else {
						stack.push({
							userContent: currentUserContent,
							includeFileDetails: false,
							retryAttempt: (currentItem.retryAttempt ?? 0) + 1,
						})
					}

					return "continue"
				}

				// A background task always backs off: without auto-approval a
				// foreground task retries only when the user clicks Retry, but a
				// background task has nobody to click it.
				const stateForBackoff = await this.access.providerRef.deref()?.getState()
				if (!stateForBackoff?.autoApprovalEnabled && !this.access.isBackground) {
					const { response } = await this.access.askSay.ask("api_req_failed", rawErrorMessage)

					if (response !== "yesButtonClicked") {
						return "return_true"
					}

					await this.access.askSay.say("api_req_retried")
				} else {
					await this.retryHandler.backoffAndAnnounce(currentItem.retryAttempt ?? 0, error)

					if (this.access.abort) {
						logger.info(
							`[Task#${this.access.taskId}.${this.access.instanceId}] Task aborted during mid-stream retry backoff`,
						)
						this.access.abortReason = "user_cancelled"
						await this.access.abortTask()
						return "return_true"
					}
				}

				if (isControlCharError) {
					const { retryUserContent, userMessageWasRemoved } =
						this.prepareControlCharRetryContent(currentUserContent)
					stack.push({
						userContent: retryUserContent,
						includeFileDetails: false,
						retryAttempt: midStreamAttempt + 1,
						rateLimitRetries: midStreamRateLimitRetries,
						previousError: error,
						userMessageWasRemoved,
					})
				} else {
					stack.push({
						userContent: currentUserContent,
						includeFileDetails: false,
						retryAttempt: midStreamAttempt + 1,
						rateLimitRetries: midStreamRateLimitRetries + (isRateLimitError(error) ? 1 : 0),
						previousError: error,
					})
				}

				return "continue"
			}
		}

		return "return_true"
	}

	/**
	 * Build the system prompt with MCP, mode, and custom instructions.
	 * Delegates to ApiRequestBuilder. `cycleState` is the request cycle's
	 * snapshot (P5); standalone callers omit it and the builder reads live.
	 */
	async getSystemPrompt(cycleState?: ProviderState): Promise<string> {
		return this.apiRequestBuilder.buildSystemPrompt(cycleState)
	}

	/**
	 * Attempt an API request with retry logic.
	 * This is an async generator that yields chunks from the API stream.
	 *
	 * `options.cycleState` is the request cycle's state snapshot (P5). The
	 * cycle passes it for the first attempt; retry re-entries omit it and
	 * read live, because a retry can run minutes later (backoff, a
	 * context-window truncation) with settings that legitimately changed.
	 */
	async *attemptApiRequest(
		retryAttempt: number = 0,
		options: {
			skipProviderRateLimit?: boolean
			contextAlreadyManaged?: boolean
			// How many of the retryAttempt retries were for HTTP 429 (not capped).
			rateLimitRetries?: number
			// The failure this request automatically retries (see isRepeatedBadRequest).
			previousError?: unknown
			/** Retries after an image refusal that taught a limit (learnFromImageRefusal); not in retryAttempt. */
			imageRetries?: number
			/** The cycle's stable-state snapshot; omit for a live read. */
			cycleState?: ProviderState
		} = {},
	): ApiStream {
		const state = options.cycleState ?? (await this.access.providerRef.deref()?.getState())

		const {
			autoApprovalEnabled,
			requestDelaySeconds,
			autoCondenseContext = SETTINGS_DEFAULTS.autoCondenseContext,
			autoCondenseContextPercent = SETTINGS_DEFAULTS.autoCondenseContextPercent,
			profileThresholds = {},
		} = state ?? {}

		const customCondensingPrompt = state?.customSupportPrompts?.CONDENSE
		// Tools and request metadata follow the task's own mode, like its system prompt.
		const mode = await this.access.getTaskMode()

		if (!options.skipProviderRateLimit) {
			await this.retryHandler.maybeWaitForProviderRateLimit(retryAttempt)
		}

		setLastGlobalApiRequestTime(performance.now())

		const systemPrompt = await this.getSystemPrompt(state)
		const { contextTokens: trackedContextTokens } = this.access.getTokenUsage()

		// AP-7: when tracked contextTokens is 0/falsy (e.g. server omitted usage →
		// zeros recorded → context tracking sees 0 forever), fall back to a local
		// estimate via countTokens over the conversation history so context
		// management (auto-condense) still runs. Keep the fast path (non-zero
		// tracked tokens) unchanged — the fallback only runs in the zero case.
		let contextTokens = trackedContextTokens
		if (!contextTokens) {
			const effectiveHistory = getEffectiveApiHistory(this.access.apiConversationHistory)
			if (effectiveHistory.length > 0) {
				try {
					const fallbackContent = flattenMessagesForTokenCount(effectiveHistory)
					if (fallbackContent.length > 0) {
						contextTokens = await this.access.api.countTokens(fallbackContent)
					}
				} catch (err) {
					logger.error(`[Task#${this.access.taskId}] Failed to compute fallback contextTokens:`, err)
					// Leave contextTokens as 0 → context management skipped (same as today)
				}
			}
		}

		// Un-deflate the reported size. When the previous request was microcompacted,
		// the provider reported the STRIPPED payload size — but `apiConversationHistory`
		// still holds the pristine content that was stripped. Comparing the pristine
		// history against the stripped measurement is what makes the threshold check
		// oscillate: compact → reported size drops under the threshold → next turn
		// skips the strip → full history goes out → over threshold → compact again.
		// Adding back what we stripped makes the gate see the true pristine size, so
		// once a task is over the threshold it stays compacted and the sent prefix
		// stops changing every turn (a precondition for any prompt-cache hit).
		if (contextTokens && this.access.microcompactStrippedTokens > 0) {
			contextTokens += this.access.microcompactStrippedTokens
		}

		// Skipped on the retry after a context-window error: the forced pass has
		// already managed the context for this request. A regular pass here would
		// recompute from the same stale token count (a rejected request reports no
		// usage) under the user's looser thresholds, conclude nothing is needed and
		// wipe the forced pass's send-time strip, resending the rejected request.
		if (contextTokens && !options.contextAlreadyManaged) {
			await this.handleContextManagement({
				state,
				systemPrompt,
				autoCondenseContext,
				autoCondenseContextPercent,
				profileThresholds,
				contextTokens,
				customCondensingPrompt,
			})
		}

		// Check auto-approval limits
		const approvalResult = await this.access.autoApprovalHandler.checkAutoApprovalLimits(
			state,
			this.access.combineMessages(this.access.clineMessages.slice(1)),
			async (type, data) => this.access.askSay.ask(type, data),
		)

		if (!approvalResult.shouldProceed) {
			throw new Error(AUTO_APPROVAL_LIMIT_MESSAGE)
		}

		// Build tools array
		const modelInfo = this.access.api.getModel().info
		const { allTools, allowedFunctionNames } = await this.apiRequestBuilder.buildToolsArray(
			state,
			this.access.apiConfiguration,
			mode,
			modelInfo,
		)
		// With allowedFunctionNames the provider gets every tool but may call only these.
		this.lastRequestToolsMode = mode
		this.lastRequestToolNames =
			allowedFunctionNames ?? allTools.flatMap((tool) => ("function" in tool ? [tool.function.name] : []))

		// Built after the tools: Claude's stored thinking blocks are bound to the system prompt
		// and the tools as well as to the earlier messages (thinkingHistory.ts).
		const { messages: cleanConversationHistory, thinkingPrefix } = this.apiRequestBuilder.buildRequestMessages({
			systemPrompt,
			tools: allTools,
		})
		this.access.requestThinkingPrefix = thinkingPrefix

		// One abort controller per request. Stop (TaskLifecycle.cancelCurrentRequest) aborts it;
		// its signal goes to the provider in the metadata, so the abort closes the HTTP request
		// itself and the server stops generating, instead of the loop only no longer reading.
		this.access.currentRequestAbortController = new AbortController()
		const abortSignal = this.access.currentRequestAbortController.signal

		const metadata = this.apiRequestBuilder.buildRequestMetadata({
			mode,
			signal: abortSignal,
			suppressPreviousResponseId: this.access.skipPrevResponseIdOnce,
			allTools,
			allowedFunctionNames,
		})

		this.access.skipPrevResponseIdOnce = false

		// Built only when error reporting or the exchange recorder is active.
		const requestParams = () => this.apiRequestBuilder.describeRequestParams(mode, allTools.length > 0)

		// Kept by reference, and only while error reporting is active (signed in to the
		// cloud): the request a failure report about this attempt describes.
		captureApiRequest(this.task, () => ({
			systemPrompt,
			messages: cleanConversationHistory as unknown as { role: string; content: unknown }[],
			toolNames: allTools.map((tool) => ("function" in tool ? tool.function.name : String(tool.type))),
			params: requestParams(),
		}))

		// Recorded in full, and only while the user records LLM exchanges in the cloud (the
		// training dataset). The sink receives the exact HTTP body the provider sends.
		const wireSink = beginExchange(this.task, retryAttempt, () => ({
			systemPrompt,
			messages: cleanConversationHistory,
			tools: allTools,
			mode,
			params: requestParams(),
		}))

		// Create API stream. The request's clock starts here, after context management,
		// approval asks and retry waits, so none of them count as the model's time.
		this.requestSentAt = performance.now()
		const stream = this.access.api.createMessage(
			systemPrompt,
			cleanConversationHistory as unknown as Anthropic.Messages.MessageParam[],
			metadata,
		)
		const iterator = stream[Symbol.asyncIterator]()

		// Set up abort handling
		abortSignal.addEventListener(
			"abort",
			() => {
				logger.debug(
					`[Task#${this.access.taskId}.${this.access.instanceId}] AbortSignal triggered for current request`,
				)
				this.access.currentRequestAbortController = undefined
			},
			{ once: true },
		)

		try {
			// Await first chunk. The same race as every later chunk (processStream), so its abort listener is
			// removed as soon as the chunk arrives instead of staying on the signal for the whole stream. The
			// idle timeout (R5) also bounds providers whose SDK gets no request timeout (Gemini, Vertex, Mistral).
			this.access.isWaitingForFirstChunk = true

			let firstChunk: IteratorResult<ApiStreamChunk>
			try {
				// The first next() runs the provider up to its HTTP request, so the wire capture
				// context only needs to cover this call.
				const firstNext = () => raceNextChunkWithAbort(iterator, abortSignal, getApiRequestTimeout())
				firstChunk = await (wireSink ? runWithWireCapture(wireSink, firstNext) : firstNext())
			} catch (error) {
				if (error instanceof StreamIdleTimeoutError) {
					// Close the HTTP request; the error then takes the normal first-chunk retry path.
					this.access.currentRequestAbortController?.abort()
				}
				throw error
			}
			yield firstChunk.value
			this.access.isWaitingForFirstChunk = false
		} catch (error) {
			this.access.isWaitingForFirstChunk = false
			this.access.currentRequestAbortController = undefined

			// One report per failed attempt; the stream-error path skips this error object.
			if (!this.access.abort) {
				reportApiError(this.task, error, retryAttempt)
			}
			failExchange(this.task, error, this.access.abort)

			const imageRetries = options.imageRetries ?? 0
			if (
				imageRetries < MAX_IMAGE_RETRIES &&
				(await learnFromImageRefusal(
					error,
					cleanConversationHistory,
					this.access.api.getModel().info,
					this.access.apiConfiguration,
				))
			) {
				logger.info(`[Task#${this.access.taskId}] The provider refused an image; learned its limit, retrying`)
				// Refit the stored images to the learned limit; the request leaves out the images over the learned count.
				await this.access.history.overwriteApiConversationHistory(this.access.apiConversationHistory)
				yield* this.attemptApiRequest(retryAttempt, {
					rateLimitRetries: options.rateLimitRetries,
					imageRetries: imageRetries + 1,
				})
				return
			}

			// Handle errors with retry logic (S3: the dispatch lives in
			// RetryHandler; the callback re-enters this generator for the
			// automatic retries)
			yield* this.retryHandler.handleApiRequestError(
				error,
				retryAttempt,
				autoApprovalEnabled,
				iterator,
				options.rateLimitRetries ?? 0,
				options.previousError,
				(nextAttempt, nextOptions) => this.attemptApiRequest(nextAttempt, { ...nextOptions, imageRetries }),
			)
			return
		}

		// No error - yield remaining chunks
		yield* iterator
	}

	/**
	 * Handle context management before API request
	 */
	private async handleContextManagement(params: {
		state: ProviderState | undefined
		systemPrompt: string
		autoCondenseContext: boolean
		autoCondenseContextPercent: number
		profileThresholds: Record<string, any>
		contextTokens: number
		customCondensingPrompt?: string
	}): Promise<void> {
		const {
			state,
			systemPrompt,
			autoCondenseContext,
			autoCondenseContextPercent,
			profileThresholds,
			contextTokens,
			customCondensingPrompt,
		} = params

		const modelInfo = this.access.api.getModel().info
		const maxTokens = getModelMaxOutputTokens({
			modelId: this.access.api.getModel().id,
			model: modelInfo,
			settings: this.access.apiConfiguration,
		})
		const contextWindow = modelInfo.contextWindow
		const currentProfileId = getCurrentProfileId(state)

		// Compute lastMessageTokens
		const lastMessage = this.access.apiConversationHistory[this.access.apiConversationHistory.length - 1]
		const lastMessageContent = lastMessage?.content
		let lastMessageTokens = 0
		if (lastMessageContent) {
			lastMessageTokens = Array.isArray(lastMessageContent)
				? await this.access.api.countTokens(lastMessageContent)
				: await this.access.api.countTokens([{ type: "text", text: lastMessageContent as string }])
		}

		await this.access.contextManager.manageContextIfNeeded({
			state,
			systemPrompt,
			autoCondenseContext,
			autoCondenseContextPercent,
			profileThresholds,
			currentProfileId,
			contextTokens,
			maxTokens,
			contextWindow,
			lastMessageTokens,
			customCondensingPrompt,
		})
	}
}
