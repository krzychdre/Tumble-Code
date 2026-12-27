import type { Anthropic } from "@anthropic-ai/sdk"

import {
	ConsecutiveMistakeError,
	SETTINGS_DEFAULTS,
	TelemetryEventName,
	getModelId,
	type ClineApiReqCancelReason,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import { t } from "../../i18n"
import { getModeBySlug } from "../../shared/modes"
import { reportMistakeLimit } from "../diagnostics/ErrorReporter"
import { formatResponse } from "../prompts/responses"
import { taskOrigin } from "../prompts/system-prompt-input"
import type { ProviderState } from "../webview/ProviderStateBuilder"
import type { Task } from "./Task"
import type { TaskAskSay } from "./TaskAskSay"
import type {
	TaskApiConfigurationAccess,
	TaskApiHandlerAccess,
	TaskBackgroundFlagAccess,
	TaskIdAccess,
} from "./access-groups"

/** Requests a task may make past its mode's budget (the first carries the reminder) before it is stopped. */
const MODE_BUDGET_GRACE_REQUESTS = 2

export interface TaskLoopGuardsAccess
	extends TaskIdAccess, TaskApiConfigurationAccess, TaskApiHandlerAccess, TaskBackgroundFlagAccess {
	readonly parentTaskId?: string
	abortReason?: ClineApiReqCancelReason
	consecutiveMistakeCount: number
	consecutiveMistakeLimit: number
	readonly effectiveMistakeLimit: number
	lastToolErrorName?: string
	microcompactStrippedTokens: number
	contextHandoff: boolean
	askSay: TaskAskSay
	getTokenUsage(): { contextTokens: number }
	getTaskMode(): Promise<string>
	abortTask(isAbandoned?: boolean): Promise<void>
	stopBackgroundTask(reason: "stuck" | "budget", message: string): Promise<void>
	handOverAtContextLimit(message: string): Promise<void>
}

/**
 * Guardrails for the task API loop: consecutive mistake limits (foreground and
 * background), mode request budgets, and delegated subtask context limits.
 */
export class TaskLoopGuards {
	private backgroundMistakeHintSent = false
	private budgetRequests = 0
	private budgetReminderSent = false

	constructor(
		private readonly access: TaskLoopGuardsAccess,
		private readonly getTask: () => Task,
	) {}

	/**
	 * Start the mode's request budget over. Called on a mode switch and on every
	 * user message, so the budget bounds one assignment rather than the whole task.
	 */
	restartModeBudget(): void {
		this.budgetRequests = 0
		this.budgetReminderSent = false
	}

	/** Telemetry of a task that reached its consecutive mistake limit. */
	private reportMistakeLimitReached(limit: number): void {
		TelemetryService.instance.capture(TelemetryEventName.CONSECUTIVE_MISTAKE_ERROR, {
			taskId: this.access.taskId,
		})
		reportMistakeLimit(this.getTask(), {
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
	 * Mistake limit for a background task (parallel subagent). At the limit the
	 * model gets one hint to change course; at twice the limit it stops as stuck.
	 */
	async handleBackgroundMistakeLimit(currentUserContent: Anthropic.Messages.ContentBlockParam[]): Promise<boolean> {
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
	 * Consecutive mistake limit check and user feedback prompt for foreground tasks.
	 */
	async handleConsecutiveMistakeLimit(currentUserContent: Anthropic.Messages.ContentBlockParam[]): Promise<void> {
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
	 * Request budget of the task's mode (`ModeConfig.maxRequests`). Retries of a
	 * failed request are not counted. Returns true when the task was stopped.
	 */
	async handleModeRequestBudget(
		state: ProviderState | undefined,
		retryAttempt: number | undefined,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
	): Promise<boolean> {
		if ((retryAttempt ?? 0) > 0) {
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
	 * Context limit handoff for delegated tasks (`new_task` child or subagent).
	 * User-started tasks keep the whole window. Returns true when handed over.
	 */
	async handleSubtaskContextLimit(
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
}
