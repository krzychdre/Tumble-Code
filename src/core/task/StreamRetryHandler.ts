import { type Anthropic } from "@anthropic-ai/sdk"
import { type ClineApiReqCancelReason } from "@tumble-code/types"

import { t } from "../../i18n"
import { logger } from "../../utils/logging"
import { failExchange } from "../dataset/ExchangeRecorder"
import { reportApiError, reportEmptyResponse } from "../diagnostics/ErrorReporter"
import { formatResponse } from "../prompts/responses"
import {
	CONTROL_CHAR_TOOL_ARGS_RETRY_HINT,
	type RetryHandler,
	apiErrorDisplayText,
	isControlCharToolArgsError,
	isPermanentAutoRetryError,
	isRateLimitError,
} from "./RetryHandler"
import { type AbortStreamFn } from "./StreamProcessorTypes"
import type { Task } from "./Task"
import { type TaskAskSay } from "./TaskAskSay"
import { type TaskMessageLog } from "./TaskMessageLog"
import {
	type TaskAbortFlagAccess,
	type TaskApiConversationHistoryAccess,
	type TaskBackgroundFlagAccess,
	type TaskIdAccess,
	type TaskProviderRefAccess,
} from "./access-groups"

/** Thrown when the user stops at the auto-approval limit; a decision, not an API failure. */
export const AUTO_APPROVAL_LIMIT_MESSAGE = "Auto-approval limit reached and user did not approve continuation"

/**
 * Stack item for the recursive request loop.
 */
export interface StackItem {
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

export type StreamCycleResult = "continue" | "return_true" | "return_false"

/**
 * Narrow Task access interface required by StreamRetryHandler for mid-stream
 * error retries and empty-assistant-response retries.
 */
export interface StreamRetryAccess
	extends
		TaskIdAccess,
		TaskProviderRefAccess,
		TaskAbortFlagAccess,
		TaskApiConversationHistoryAccess,
		TaskBackgroundFlagAccess {
	instanceId: string
	abandoned: boolean
	abortReason?: ClineApiReqCancelReason
	// Why a background task ended on a non-retryable API error (see Task#apiFailureMessage).
	apiFailureMessage?: string
	consecutiveNoAssistantMessagesCount: number
	history: TaskMessageLog
	askSay: TaskAskSay
	// The task's own mode (see Task#getTaskMode). Provider state holds the FOCUSED
	// task's mode, which a background subagent or a delegated child does not share.
	getTaskMode(): Promise<string>
	abortTask(isAbandoned?: boolean): Promise<void>
}

export interface LastRequestToolsSnapshot {
	lastRequestToolsMode: string | undefined
	lastRequestToolNames: string[]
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
 * Handles mid-stream failure retries and empty-assistant-response retries for TaskApiLoop.
 */
export class StreamRetryHandler {
	constructor(
		private readonly access: StreamRetryAccess,
		private readonly retryHandler: RetryHandler,
		private readonly getTask: () => Task,
		private readonly getLastRequestTools: () => LastRequestToolsSnapshot,
	) {}

	/**
	 * Handle empty assistant response.
	 */
	async handleEmptyAssistantResponse(
		currentItem: StackItem,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
		stack: StackItem[],
	): Promise<StreamCycleResult> {
		this.access.consecutiveNoAssistantMessagesCount++
		// Every empty answer is reported (not only the second one the user sees as an
		// error row): the first is the one whose request explains the failure.
		reportEmptyResponse(this.getTask(), "no_assistant_messages", currentItem.retryAttempt)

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
				retryAttempt: retryAttempt + 1,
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
	async withEmptyResponseRetryNote(
		content: Anthropic.Messages.ContentBlockParam[],
	): Promise<Anthropic.Messages.ContentBlockParam[]> {
		const { lastRequestToolsMode, lastRequestToolNames } = this.getLastRequestTools()
		const modeUnchanged = (await this.access.getTaskMode()) === lastRequestToolsMode
		const withoutEarlierNote = content.filter(
			(block) => !(block.type === "text" && formatResponse.isEmptyResponseRetryNote(block.text)),
		)

		return [
			...withoutEarlierNote,
			{
				type: "text",
				text: formatResponse.emptyResponseRetryNote(modeUnchanged ? lastRequestToolNames : undefined),
			},
		]
	}

	/**
	 * A copy of `content` ending with one control-character tool-args retry hint,
	 * popping the trailing `user` message from history (when present) so the retry
	 * replaces it without creating consecutive user messages or breaking any
	 * preceding `tool_use`/`tool_result` pairing.
	 */
	prepareControlCharRetryContent(currentUserContent: Anthropic.Messages.ContentBlockParam[]): {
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
	 * Build the next request stack item for a stream-error retry. Control-char
	 * retries attach a single deduplicated formatting hint and record whether
	 * the trailing user message was popped; optional fields (`rateLimitRetries`,
	 * `previousError`) are set only when provided so permanent-error manual
	 * retries preserve their exact shape.
	 */
	private buildRetryStackItem(params: {
		currentUserContent: Anthropic.Messages.ContentBlockParam[]
		retryAttempt: number
		isControlCharError: boolean
		rateLimitRetries?: number
		previousError?: unknown
	}): StackItem {
		const { currentUserContent, retryAttempt, isControlCharError, rateLimitRetries, previousError } = params
		const item: StackItem = {
			userContent: currentUserContent,
			includeFileDetails: false,
			retryAttempt,
		}
		if (rateLimitRetries !== undefined) {
			item.rateLimitRetries = rateLimitRetries
		}
		if (previousError !== undefined) {
			item.previousError = previousError
		}
		if (isControlCharError) {
			const { retryUserContent, userMessageWasRemoved } = this.prepareControlCharRetryContent(currentUserContent)
			item.userContent = retryUserContent
			item.userMessageWasRemoved = userMessageWasRemoved
		}
		return item
	}

	/**
	 * Handle stream errors.
	 */
	async handleStreamError(
		error: unknown,
		abortStream: AbortStreamFn,
		currentItem: StackItem,
		currentUserContent: Anthropic.Messages.ContentBlockParam[],
		stack: StackItem[],
	): Promise<StreamCycleResult> {
		// Before abortStream: the exchange records the partial answer as it stood. An exchange
		// the first-chunk path already sent is not sent again.
		failExchange(this.getTask(), error, this.access.abort || isLoopControlError(error))
		if (!this.access.abandoned) {
			// Before abortStream: the report reads the partial answer as it stood when the
			// stream failed. An error the first-chunk path already reported is skipped there.
			if (!this.access.abort && !isLoopControlError(error)) {
				reportApiError(this.getTask(), error, currentItem.retryAttempt ?? 0)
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
				// with or without auto-approval (same shared check as RetryHandler).
				if (isPermanentAutoRetryError(error, currentItem.previousError)) {
					const { response } = await this.access.askSay.ask("api_req_failed", rawErrorMessage)

					if (response !== "yesButtonClicked") {
						return "return_true"
					}

					await this.access.askSay.say("api_req_retried")
					stack.push(
						this.buildRetryStackItem({
							currentUserContent,
							retryAttempt: midStreamAttempt + 1,
							isControlCharError,
						}),
					)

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

				stack.push(
					this.buildRetryStackItem({
						currentUserContent,
						retryAttempt: midStreamAttempt + 1,
						isControlCharError,
						rateLimitRetries: isControlCharError
							? midStreamRateLimitRetries
							: midStreamRateLimitRetries + (isRateLimitError(error) ? 1 : 0),
						previousError: error,
					}),
				)

				return "continue"
			}
		}

		return "return_true"
	}
}
