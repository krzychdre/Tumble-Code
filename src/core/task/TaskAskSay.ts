import EventEmitter from "events"

import {
	type ClineMessage,
	type ClineAsk,
	type ClineSay,
	type ClineAskResponse,
	type ToolProgressStatus,
	type ContextCondense,
	type ContextTruncation,
	type ContextPrune,
	type QueuedMessage,
	TumbleCodeEventName,
	TaskStatus,
	isIdleAsk,
	isInteractiveAsk,
	isResumableAsk,
} from "@tumble-code/types"
import { type ToolName } from "@tumble-code/types"

import { type TaskMessageLog } from "./TaskMessageLog"
import { resolveAskMessageTransition } from "./toolAskIdentity"
import { checkAutoApproval, type CheckAutoApprovalResult } from "../auto-approval"
import { findLastIndex } from "@tumble-code/core/browser"
import { formatResponse } from "../prompts/responses"
import { AskIgnoredError } from "./AskIgnoredError"
import { type MessageQueueService } from "../message-queue/MessageQueueService"
import { type ClineProvider } from "../webview/ClineProvider"
import { type AutoApprovalOverride } from "./Task"
import pWaitFor from "p-wait-for"
import { logger } from "../../utils/logging"
import { noteToolCallKind, noteToolFailure } from "../diagnostics/ErrorReporter"
import {
	TaskAbortFlagAccess,
	TaskBackgroundFlagAccess,
	TaskClineMessagesAccess,
	TaskIdAccess,
	TaskProviderRefAccess,
	TaskWorkingDirectoryAccess,
} from "./access-groups"

/**
 * How long a headless subagent's interactive ask (followup question) may wait
 * for a user answer before falling back to a plain approval. Keeps unattended
 * fan-outs bounded while giving a watching user a real window to reply.
 */
export const SUBAGENT_ASK_FALLBACK_TIMEOUT_MS = 5 * 60 * 1000

export interface TaskAskSayAccess
	extends
		TaskIdAccess,
		TaskProviderRefAccess,
		TaskAbortFlagAccess,
		TaskClineMessagesAccess,
		TaskBackgroundFlagAccess,
		TaskWorkingDirectoryAccess {
	instanceId: string
	askResponse?: ClineAskResponse
	askResponseText?: string
	askResponseImages?: string[]
	lastMessageTs?: number
	idleAsk?: ClineMessage
	resumableAsk?: ClineMessage
	interactiveAsk?: ClineMessage
	autoApprovalTimeoutRef?: NodeJS.Timeout
	messageQueueService: MessageQueueService
	history: TaskMessageLog
	emit: EventEmitter["emit"]
	checkpointSave: (force?: boolean, suppressMessage?: boolean) => Promise<unknown>
	/** Sends a queued user message as if the user had just submitted it. */
	submitUserMessage: (text: string, images?: string[]) => Promise<void>
	/** Starts the mode's request budget over (TaskApiLoop#restartModeBudget). */
	restartModeBudget: () => void
	/**
	 * Optional per-task auto-approval override (headless background tasks). Checked
	 * before the global auto-approval state; returns "approve"/"deny" to resolve an
	 * ask without user interaction, or undefined to defer to normal handling.
	 * May be async; receives `isProtected` so the policy can factor in protected-file
	 * status.
	 */
	autoApprovalOverride?: AutoApprovalOverride
}

export class TaskAskSay {
	constructor(private readonly access: TaskAskSayAccess) {}

	/**
	 * The task status, derived from the pending ask: an interactive ask wins over a
	 * resumable one, which wins over an idle one; no pending ask means running.
	 */
	get taskStatus(): TaskStatus {
		if (this.access.interactiveAsk) {
			return TaskStatus.Interactive
		}

		if (this.access.resumableAsk) {
			return TaskStatus.Resumable
		}

		if (this.access.idleAsk) {
			return TaskStatus.Idle
		}

		return TaskStatus.Running
	}

	/** The pending ask message (idle, resumable or interactive), if any. */
	get taskAsk(): ClineMessage | undefined {
		return this.access.idleAsk || this.access.resumableAsk || this.access.interactiveAsk
	}

	/** The user messages waiting in the queue. */
	get queuedMessages(): QueuedMessage[] {
		return this.access.messageQueueService.messages
	}

	/**
	 * Submit the next queued user message, if there is one, on the next tick, so a
	 * message queued while a tool was running does not stay stuck in the queue.
	 */
	processQueuedMessages(): void {
		if (this.access.messageQueueService.isEmpty()) {
			return
		}
		const queued = this.access.messageQueueService.dequeueMessage()
		if (queued) {
			setTimeout(() => {
				this.access
					.submitUserMessage(queued.text, queued.images)
					.catch((err) => logger.error(`[Task] Failed to submit queued message:`, err))
			}, 0)
		}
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
		// If this Cline instance was aborted by the provider, then the only
		// thing keeping us alive is a promise still running in the background,
		// in which case we don't want to send its result to the webview as it
		// is attached to a new instance of Cline now. So we can safely ignore
		// the result of any active promises, and this class will be
		// deallocated. (Although we set Cline = undefined in provider, that
		// simply removes the reference to this instance, but the instance is
		// still alive until this promise resolves or rejects.)
		if (this.access.abort) {
			throw new Error(`[TumbleCode#ask] task ${this.access.taskId}.${this.access.instanceId} aborted`)
		}

		const provider = this.access.providerRef.deref()
		const { state, approval } = await this.resolveAskApproval(provider, type, text, partial, isProtected)

		// Keep queued user messages intact during command_output asks. Those asks
		// are terminal flow-control, not conversational turns.
		const shouldDrainQueuedMessageForAsk = type !== "command_output"
		// An ask that takes a message queued before it is answered at once, as an
		// auto-approved one is: no client may show it as waiting (the CLI's print
		// mode exited on such a completion while the task went on).
		const isAutoAnswered =
			approval.decision === "approve" ||
			approval.decision === "deny" ||
			(partial !== true && shouldDrainQueuedMessageForAsk && !this.access.messageQueueService.isEmpty())

		const askTs = await this.upsertAskMessage(type, text, partial, progressStatus, isProtected, isAutoAnswered)

		const timeouts: NodeJS.Timeout[] = []
		let result: { response: ClineAskResponse; text?: string; images?: string[] }
		try {
			if (approval.decision === "approve") {
				this.approveAsk()
			} else if (approval.decision === "deny") {
				this.denyAsk()
			} else if (approval.decision === "timeout") {
				// Store the auto-approval timeout so it can be cancelled if user interacts
				this.access.autoApprovalTimeoutRef = setTimeout(() => {
					const { askResponse, text, images } = approval.fn()
					this.handleWebviewAskResponse(askResponse, text, images)
					this.access.autoApprovalTimeoutRef = undefined
				}, approval.timeout)
				timeouts.push(this.access.autoApprovalTimeoutRef)
			}

			// The state is mutable if the message is complete and the task will
			// block (via the `pWaitFor`).
			const isBlocking = !(this.access.askResponse !== undefined || this.access.lastMessageTs !== askTs)
			const isMessageQueued = !this.access.messageQueueService.isEmpty()
			const isStatusMutable = !partial && isBlocking && !isMessageQueued && approval.decision === "ask"

			// The task stops here until the user answers: write the coalesced message
			// list now, so the file is current while nothing else happens (CORE-R7 step 4).
			if (isBlocking && approval.decision !== "approve" && approval.decision !== "deny") {
				await this.access.history.flushClineMessages()
			}

			if (!isStatusMutable && isMessageQueued && shouldDrainQueuedMessageForAsk) {
				this.dispatchQueuedMessageForAsk(type)
			}

			this.scheduleAskTimeouts({
				timeouts,
				provider,
				type,
				askTs,
				isStatusMutable,
				approval,
				subagentFollowupTimeoutSec: state?.subagentFollowupTimeoutSec,
			})

			result = await this.waitForAskResponse(askTs, type, shouldDrainQueuedMessageForAsk)
		} finally {
			// Cancel all pending timeouts (including auto-approval) so completed,
			// superseded, or aborted asks never leak timers.
			timeouts.forEach((timeout) => clearTimeout(timeout))
			this.cancelAutoApprovalTimeout()
		}

		// Switch back to an active state.
		if (this.access.idleAsk || this.access.resumableAsk || this.access.interactiveAsk) {
			this.access.idleAsk = undefined
			this.access.resumableAsk = undefined
			this.access.interactiveAsk = undefined
			this.access.emit(TumbleCodeEventName.TaskActive, this.access.taskId)
		}

		this.access.emit(TumbleCodeEventName.TaskAskResponded)
		return result
	}

	/**
	 * Resolve auto-approval before adding the message so the state snapshot
	 * sent to the webview already carries `isAnswered: true` when the ask will
	 * be immediately resolved. A partial ask skips both the settings read and
	 * the decision because it returns via `AskIgnoredError` before either is used.
	 */
	private async resolveAskApproval(
		provider: ClineProvider | undefined,
		type: ClineAsk,
		text: string | undefined,
		partial: boolean | undefined,
		isProtected: boolean | undefined,
	): Promise<{
		state: Awaited<ReturnType<ClineProvider["getState"]>> | undefined
		approval: CheckAutoApprovalResult
	}> {
		if (partial === true) {
			return { state: undefined, approval: { decision: "ask" } }
		}

		const baseState = provider ? await provider.getState() : undefined
		// Resolve relative tool paths (plan-review write gate) against the
		// asking task's own cwd: it may differ from the provider's when the
		// task runs in a worktree.
		const state = baseState ? { ...baseState, cwd: this.access.cwd ?? baseState.cwd } : undefined
		// Per-task override first (headless background tasks): lets a task run
		// autonomously without mutating the global auto-approval settings. Only
		// short-circuits when it returns a concrete "approve"/"deny"; otherwise
		// falls through to the normal global auto-approval flow.
		const override = await this.access.autoApprovalOverride?.(type, text, isProtected)
		const approval: CheckAutoApprovalResult =
			override === "approve"
				? { decision: "approve" }
				: override === "deny"
					? { decision: "deny" }
					: await checkAutoApproval({ state, ask: type, text, isProtected })

		return { state, approval }
	}

	private async upsertAskMessage(
		type: ClineAsk,
		text: string | undefined,
		partial: boolean | undefined,
		progressStatus: ToolProgressStatus | undefined,
		isProtected: boolean | undefined,
		isAutoAnswered: boolean,
	): Promise<number> {
		const transition = resolveAskMessageTransition(this.access.clineMessages, type, text, partial)

		if (transition.kind === "update_partial") {
			const target = this.access.clineMessages[transition.index]
			target.text = text
			target.partial = true
			target.progressStatus = progressStatus
			target.isProtected = isProtected
			this.access.history.updateClineMessage(target)
			throw new AskIgnoredError(transition.reason)
		}

		if (transition.kind === "insert_partial") {
			const askTs = Date.now()
			this.access.lastMessageTs = askTs
			await this.access.history.addToClineMessages({
				ts: askTs,
				type: "ask",
				ask: type,
				text,
				partial: true,
				isProtected,
			})
			throw new AskIgnoredError(transition.reason)
		}

		this.access.askResponse = undefined
		this.access.askResponseText = undefined
		this.access.askResponseImages = undefined

		if (transition.kind === "finalize_existing") {
			const target = this.access.clineMessages[transition.index]
			// Preserve `ts` once assigned: the webview keys Virtuoso rows by `ts`,
			// so changing it at the end of streaming unmounts/remounts the row and
			// causes flickering.
			const askTs = target.ts
			this.access.lastMessageTs = askTs
			target.text = text
			target.partial = false
			target.progressStatus = progressStatus
			target.isProtected = isProtected
			if (isAutoAnswered) {
				target.isAnswered = true
			}
			await this.access.history.saveClineMessages()
			this.access.history.updateClineMessage(target)
			return askTs
		}

		const askTs = Date.now()
		this.access.lastMessageTs = askTs
		await this.access.history.addToClineMessages({
			ts: askTs,
			type: "ask",
			ask: type,
			text,
			isProtected,
			isAnswered: isAutoAnswered || undefined,
		})
		return askTs
	}

	private dispatchQueuedMessageForAsk(type: ClineAsk): void {
		const message = this.access.messageQueueService.dequeueMessage()
		if (!message) {
			return
		}
		if (type === "tool" || type === "command" || type === "use_mcp_server") {
			// For tool approvals, approve first and include any queued text/images.
			this.handleWebviewAskResponse("yesButtonClicked", message.text, message.images)
		} else {
			// For other ask types (like followup), fulfill the ask directly.
			this.handleWebviewAskResponse("messageResponse", message.text, message.images)
		}
	}

	private scheduleAskTimeouts({
		timeouts,
		provider,
		type,
		askTs,
		isStatusMutable,
		approval,
		subagentFollowupTimeoutSec,
	}: {
		timeouts: NodeJS.Timeout[]
		provider: ClineProvider | undefined
		type: ClineAsk
		askTs: number
		isStatusMutable: boolean
		approval: CheckAutoApprovalResult
		subagentFollowupTimeoutSec?: number
	}): void {
		if (isStatusMutable) {
			const statusMutationTimeout = 2_000
			const statusMutation:
				| {
						field: "interactiveAsk" | "resumableAsk" | "idleAsk"
						event: TumbleCodeEventName
						postInteractionRequired?: boolean
				  }
				| undefined = isInteractiveAsk(type)
				? {
						field: "interactiveAsk",
						event: TumbleCodeEventName.TaskInteractive,
						postInteractionRequired: true,
					}
				: isResumableAsk(type)
					? { field: "resumableAsk", event: TumbleCodeEventName.TaskResumable }
					: isIdleAsk(type)
						? { field: "idleAsk", event: TumbleCodeEventName.TaskIdle }
						: undefined

			if (statusMutation) {
				timeouts.push(
					setTimeout(() => {
						const message = this.access.history.findMessageByTimestamp(askTs)

						if (message) {
							this.access[statusMutation.field] = message
							this.access.emit(statusMutation.event, this.access.taskId)
							if (statusMutation.postInteractionRequired) {
								provider?.postMessageToWebview({ type: "interactionRequired" })
							}
						}
					}, statusMutationTimeout),
				)
			}
		}

		// A headless subagent may block on an ask the user never notices (its
		// panel row shows "awaiting input", but nobody is watching). Bound the
		// wait (`subagentFollowupTimeoutSec`, 0 = answer immediately) so
		// unattended fan-outs always make progress. A followup question is
		// approved, while a permission ask (tool/command/MCP) is denied.
		if (this.access.isBackground && approval.decision === "ask") {
			const fallbackMs = Math.max(
				0,
				(subagentFollowupTimeoutSec ?? SUBAGENT_ASK_FALLBACK_TIMEOUT_MS / 1000) * 1000,
			)
			const isPermissionAsk = type === "tool" || type === "command" || type === "use_mcp_server"
			timeouts.push(
				setTimeout(() => {
					if (this.access.askResponse === undefined && this.access.lastMessageTs === askTs) {
						this.handleWebviewAskResponse(isPermissionAsk ? "noButtonClicked" : "yesButtonClicked")
					}
				}, fallbackMs),
			)
		}
	}

	private async waitForAskResponse(
		askTs: number,
		type: ClineAsk,
		shouldDrainQueuedMessageForAsk: boolean,
	): Promise<{ response: ClineAskResponse; text?: string; images?: string[] }> {
		await pWaitFor(
			() => {
				if (this.access.abort) {
					return true
				}

				if (this.access.askResponse !== undefined || this.access.lastMessageTs !== askTs) {
					return true
				}

				// If a queued message arrives while we're blocked on an ask (e.g. a follow-up
				// suggestion click that was incorrectly queued due to UI state), consume it
				// immediately so the task doesn't hang.
				if (shouldDrainQueuedMessageForAsk && !this.access.messageQueueService.isEmpty()) {
					this.dispatchQueuedMessageForAsk(type)
				}

				return false
			},
			{ interval: 100 },
		)

		if (this.access.abort) {
			throw new Error(`[TumbleCode#ask] task ${this.access.taskId}.${this.access.instanceId} aborted`)
		}

		if (this.access.lastMessageTs !== askTs) {
			// Could happen if we send multiple asks in a row i.e. with
			// command_output. It's important that when we know an ask could
			// fail, it is handled gracefully.
			throw new AskIgnoredError("superseded")
		}

		const result = {
			response: this.access.askResponse!,
			text: this.access.askResponseText,
			images: this.access.askResponseImages,
		}
		this.access.askResponse = undefined
		this.access.askResponseText = undefined
		this.access.askResponseImages = undefined
		return result
	}

	/** Whether `ask()` is blocked on its last message right now, so an answer would be read at once. */
	isWaitingForAnswer(): boolean {
		const last = this.access.clineMessages.at(-1)
		return (
			last?.type === "ask" &&
			!last.partial &&
			last.ts === this.access.lastMessageTs &&
			this.access.askResponse === undefined
		)
	}

	handleWebviewAskResponse(askResponse: ClineAskResponse, text?: string, images?: string[]) {
		// Clear any pending auto-approval timeout when user responds
		this.cancelAutoApprovalTimeout()

		this.access.askResponse = askResponse
		this.access.askResponseText = text
		this.access.askResponseImages = images

		// Create a checkpoint whenever the user sends a message.
		// Use allowEmpty=true to ensure a checkpoint is recorded even if there are no file changes.
		// Suppress the checkpoint_saved chat row for this particular checkpoint to keep the timeline clean.
		if (askResponse === "messageResponse") {
			void this.access.checkpointSave(false, true)
			this.access.restartModeBudget()
		}

		// Mark the last follow-up question as answered
		if (askResponse === "messageResponse" || askResponse === "yesButtonClicked") {
			// Find the last unanswered follow-up message using findLastIndex
			const lastFollowUpIndex = findLastIndex(
				this.access.clineMessages,
				(msg) => msg.type === "ask" && msg.ask === "followup" && !msg.isAnswered,
			)

			if (lastFollowUpIndex !== -1) {
				// Mark this follow-up as answered
				this.access.clineMessages[lastFollowUpIndex].isAnswered = true
				// A view that gets new messages alone would not see this otherwise (CORE-R7).
				void this.access.history.postEditedClineMessage(this.access.clineMessages[lastFollowUpIndex])
				// Save the updated messages
				this.access.history.saveClineMessages().catch((error) => {
					logger.error("Failed to save answered follow-up state:", error)
				})
			}
		}

		// Mark the last tool-approval ask as answered when user approves (or auto-approval)
		if (askResponse === "yesButtonClicked") {
			const lastToolAskIndex = findLastIndex(
				this.access.clineMessages,
				(msg) => msg.type === "ask" && msg.ask === "tool" && !msg.isAnswered,
			)
			if (lastToolAskIndex !== -1) {
				this.access.clineMessages[lastToolAskIndex].isAnswered = true
				void this.access.history.updateClineMessage(this.access.clineMessages[lastToolAskIndex])
				this.access.history.saveClineMessages().catch((error) => {
					logger.error("Failed to save answered tool-ask state:", error)
				})
			}
		}
	}

	/**
	 * Cancel any pending auto-approval timeout.
	 * Called when user interacts (types, clicks buttons, etc.) to prevent the timeout from firing.
	 */
	cancelAutoApprovalTimeout(): void {
		if (this.access.autoApprovalTimeoutRef) {
			clearTimeout(this.access.autoApprovalTimeoutRef)
			this.access.autoApprovalTimeoutRef = undefined
		}
	}

	approveAsk({ text, images }: { text?: string; images?: string[] } = {}) {
		this.handleWebviewAskResponse("yesButtonClicked", text, images)
	}

	denyAsk({ text, images }: { text?: string; images?: string[] } = {}) {
		this.handleWebviewAskResponse("noButtonClicked", text, images)
	}

	supersedePendingAsk(): void {
		this.access.lastMessageTs = Date.now()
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
		contextPrune?: ContextPrune,
	): Promise<undefined> {
		if (this.access.abort) {
			throw new Error(`[TumbleCode#say] task ${this.access.taskId}.${this.access.instanceId} aborted`)
		}

		// An error row shown while a tool call runs belongs to that call's error report
		// (a no-op unless error reporting is active and a tool call is being watched).
		if ((type === "error" || type === "diff_error") && !partial) {
			noteToolFailure(this.access, text, type)
		}

		if (partial !== undefined) {
			const lastMessage = this.access.clineMessages.at(-1)

			const isUpdatingPreviousPartial =
				lastMessage && lastMessage.partial && lastMessage.type === "say" && lastMessage.say === type

			if (partial) {
				if (isUpdatingPreviousPartial) {
					// Existing partial message, so update it.
					lastMessage.text = text
					lastMessage.images = images
					lastMessage.partial = partial
					lastMessage.progressStatus = progressStatus
					this.access.history.updateClineMessage(lastMessage)
				} else {
					// This is a new partial message, so add it with partial state.
					const sayTs = Date.now()

					if (!options.isNonInteractive) {
						this.access.lastMessageTs = sayTs
					}

					await this.access.history.addToClineMessages({
						ts: sayTs,
						type: "say",
						say: type,
						text,
						images,
						partial,
						contextCondense,
						contextTruncation,
						contextPrune,
					})
				}
			} else {
				// New now have a complete version of a previously partial message.
				// This is the complete version of a previously partial
				// message, so replace the partial with the complete version.
				if (isUpdatingPreviousPartial) {
					if (!options.isNonInteractive) {
						this.access.lastMessageTs = lastMessage.ts
					}

					lastMessage.text = text
					lastMessage.images = images
					lastMessage.partial = false
					lastMessage.progressStatus = progressStatus

					// Instead of streaming partialMessage events, we do a save
					// and post like normal to persist to disk.
					await this.access.history.saveClineMessages()

					// More performant than an entire `postStateToWebview`.
					this.access.history.updateClineMessage(lastMessage)
				} else {
					// This is a new and complete message, so add it like normal.
					const sayTs = Date.now()

					if (!options.isNonInteractive) {
						this.access.lastMessageTs = sayTs
					}

					await this.access.history.addToClineMessages({
						ts: sayTs,
						type: "say",
						say: type,
						text,
						images,
						contextCondense,
						contextTruncation,
						contextPrune,
					})
				}
			}
		} else {
			// This is a new non-partial message, so add it like normal.
			const sayTs = Date.now()

			// A "non-interactive" message is a message is one that the user
			// does not need to respond to. We don't want these message types
			// to trigger an update to `lastMessageTs` since they can be created
			// asynchronously and could interrupt a pending ask.
			if (!options.isNonInteractive) {
				this.access.lastMessageTs = sayTs
			}

			await this.access.history.addToClineMessages({
				ts: sayTs,
				type: "say",
				say: type,
				text,
				images,
				checkpoint,
				contextCondense,
				contextTruncation,
				contextPrune,
			})
		}
	}

	async sayAndCreateMissingParamError(toolName: ToolName, paramName: string, relPath?: string) {
		noteToolCallKind(this.access, "invalid_tool_call")
		await this.say(
			"error",
			`Tumble tried to use ${toolName}${
				relPath ? ` for '${relPath.toPosix()}'` : ""
			} without value for required parameter '${paramName}'. Retrying...`,
		)
		return formatResponse.toolError(formatResponse.missingToolParameterError(paramName), toolName)
	}
}
