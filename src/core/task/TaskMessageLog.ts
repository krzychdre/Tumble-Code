import { Anthropic } from "@anthropic-ai/sdk"
import EventEmitter from "events"
import * as fs from "fs/promises"
import * as path from "path"
import pWaitFor from "p-wait-for"
import { safeWriteJson, writeFileAtomic } from "@tumble-code/core/fs"

import { type ApiMessage, readApiMessages, readTaskMessages, taskMetadata } from "../task-persistence"
import { GlobalFileNames } from "../../shared/globalFileNames"
import { getTaskDirectoryPath } from "../../utils/storage"
import { perfCounters } from "../../utils/perfCounters"

import {
	type ClineMessage,
	type HistoryItem,
	TumbleCodeEventName,
	TelemetryEventName,
	type ProviderSettings,
	SETTINGS_DEFAULTS,
	type TokenUsage,
	type ToolUsage,
} from "@tumble-code/types"

import { CloudService } from "@tumble-code/cloud"

import { type ApiHandler } from "../../api"
import type { ConversationMessage } from "../../api/transform/conversation-message"
import type { ThoughtSignatureContentBlock } from "../../api/transform/gemini-format"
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

import { getEffectiveApiHistory } from "../condense"

import { validateAndFixToolResultIds } from "./validateToolResultIds"
import { type ErrorReportTask, reportToolResultIdRepair } from "../diagnostics/ErrorReporter"

import { defaultModeSlug } from "../../shared/modes"

import { type ClineProvider } from "../webview/ClineProvider"
import type { TaskHistoryLineage } from "./Task"

import {
	type MessageContent,
	buildReasoningBlock,
	buildEncryptedReasoningBlock,
	insertBlockBeforeContent,
	insertBlockAfterContent,
	convertOrphanedToolResultsToText,
} from "./TaskMessageLog.helpers"
import { logger } from "../../utils/logging"
import { type ResponseThinking, placeThinkingBlocks } from "./thinkingHistory"
import { PARTIAL_ARGS_PARSE_INTERVAL_MS } from "../assistant-message/NativeToolCallParser"
import { fitImageBlocks, hasImageBlock } from "../images/fitImageBlocks"
import { imageLimitsForModel } from "../images/imageLimits"
import type { ImageLimits } from "../images/imageFitRules"

export interface TaskMessageLogAccess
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
	globalStoragePath: string

	// Pending tool results state (for flushPendingToolResultsToHistory)
	userMessageContent: (Anthropic.TextBlockParam | Anthropic.ImageBlockParam | Anthropic.ToolResultBlockParam)[]
	/** Swaps spilled tool results for their previews once the artifacts exist (P10). */
	settlePendingToolResultSpills(): Promise<void>
	assistantMessageSavedToHistory: boolean

	// Task metadata (for saveClineMessages)
	rootTaskId?: string
	parentTaskId?: string
	taskNumber: number
	_taskMode: string | undefined
	_taskApiConfigName: string | undefined
	taskApiConfigReady: Promise<void>
	initialStatus?: "active" | "delegated" | "completed"
	/** Set on a parallel subagent: its history item is a subtask of the fan-out parent. */
	historyLineage?: TaskHistoryLineage

	// Token usage (for saveClineMessages)
	toolUsage: ToolUsage
	debouncedEmitTokenUsage: (tokenUsage: TokenUsage, toolUsage: ToolUsage) => void

	// Event emission
	emit: EventEmitter["emit"]

	// Callback for operations needing full Task context
	restoreTodoListForTask: () => void

	// isBackground (TaskBackgroundFlagAccess): a background task writes a
	// history item only when it has a historyLineage (a parallel subagent).

	// Set when the task is cleared or replaced (see Task.abandoned).
	abandoned?: boolean
}

/**
 * While a task streams, `ui_messages.json` writes are coalesced (CORE-R7 step 4):
 * a write runs once the task has been quiet for this long...
 */
export const CLINE_MESSAGES_SAVE_IDLE_MS = 1_000

/** ...and at least this often while messages keep coming (the most a crash can lose). */
export const CLINE_MESSAGES_SAVE_MAX_WAIT_MS = 3_000

/**
 * A streaming message's partial updates are posted at most once per this
 * interval, the rate of the streamed tool-argument previews (API P2). Each post
 * carries the whole message, and the webview re-renders the chat for each one:
 * a post per streamed token is quadratic in the message length and, at a few
 * hundred tokens per second, left the chat far behind the model. The message in
 * memory is still updated on every chunk.
 */
export const PARTIAL_UPDATE_POST_INTERVAL_MS = PARTIAL_ARGS_PARSE_INTERVAL_MS

/** Every TaskMessageLog with a coalesced write pending (for {@link flushPendingClineMessageSaves}). */
const historiesWithPendingSave = new Set<TaskMessageLog>()

/**
 * Runs every pending coalesced `ui_messages.json` write now. `deactivate` awaits
 * it, so closing VS Code or the CLI while a task streams loses nothing: the
 * provider's own task disposal is not awaited on shutdown.
 */
export async function flushPendingClineMessageSaves(): Promise<void> {
	await Promise.all([...historiesWithPendingSave].map((history) => history.flushClineMessages()))
}

export class TaskMessageLog {
	/** The coalesced `ui_messages.json` write, while one is pending. */
	private pendingSave?: { idle: NodeJS.Timeout; maxWait: NodeJS.Timeout }
	/** Writes run one after another, each with the list as it is when it starts. */
	private saveChain: Promise<unknown> = Promise.resolve()
	/** API conversation history writes run one after another so older snapshots cannot overwrite newer ones. */
	private saveApiChain: Promise<unknown> = Promise.resolve()
	private hasWrittenClineMessages = false
	/** The image limits the history was last fitted to, as JSON. */
	private historyImageLimits?: string
	/** The partial message whose update was posted last, and when. */
	private lastPartialPost?: { message: ClineMessage; at: number }
	/** A partial update the interval held back; its timer posts it, or the next post does first. */
	private heldPartialPost?: { message: ClineMessage; timer: NodeJS.Timeout }

	constructor(private readonly access: TaskMessageLogAccess) {}

	// API Conversation History

	async getSavedApiConversationHistory(): Promise<ApiMessage[]> {
		return readApiMessages({ taskId: this.access.taskId, globalStoragePath: this.access.globalStoragePath })
	}

	async addToApiConversationHistory(message: ConversationMessage, reasoning?: string, thinking?: ResponseThinking) {
		const messageWithTs: ApiMessage =
			message.role === "assistant"
				? this.processAssistantMessage(message, reasoning, thinking)
				: this.processUserMessage(await this.fitImagesOfNewMessage({ ...message }))

		this.access.apiConversationHistory.push(messageWithTs)
		await this.saveApiConversationHistory()
	}

	/**
	 * Build the assistant message with reasoning/thinking/encrypted blocks
	 * and thought signature blocks inserted into the content array.
	 */
	private processAssistantMessage(
		message: Anthropic.AssistantMessageParam,
		reasoning?: string,
		thinking?: ResponseThinking,
	): ApiMessage {
		// Capture the encrypted_content / thought signatures from the provider
		// (e.g., OpenAI Responses API, Google GenAI) if present.
		const handler = this.access.api as ApiHandler & {
			getResponseId?: () => string | undefined
			getEncryptedContent?: () => { encrypted_content: string; id?: string } | undefined
			getThoughtSignatures?: () => ThoughtSignatureContentBlock[]
			getSummary?: () => unknown[] | undefined
			getReasoningDetails?: () => ApiMessage["reasoning_details"]
		}

		const responseId = handler.getResponseId?.()
		const reasoningData = handler.getEncryptedContent?.()
		const reasoningSummary = handler.getSummary?.()
		const reasoningDetails = handler.getReasoningDetails?.()

		// Start from the original assistant message. `content` is widened to
		// MessageContent while the reasoning blocks are inserted: stored
		// reasoning/thought-signature blocks are not in Anthropic's
		// ContentBlockParam union, hence the cast on return.
		const messageWithTs: Omit<ApiMessage, "content"> & { content: MessageContent } = {
			...message,
			...(responseId ? { id: responseId } : {}),
			ts: Date.now(),
		}

		// Store reasoning_details array if present (for models like Gemini 3)
		if (reasoningDetails) {
			messageWithTs.reasoning_details = reasoningDetails
		}

		// Store reasoning: Claude's signed thinking blocks or xAI's reasoning items (when the
		// model's are kept, see thinkingHistory.ts), plain text (most providers), or encrypted
		// (OpenAI Native).
		// Skip if reasoning_details already contains the reasoning (to avoid duplication).
		let content: MessageContent = messageWithTs.content

		if (thinking) {
			// The assembler, the only caller with thinking blocks, builds an array.
			content = placeThinkingBlocks(message.content as Anthropic.Messages.ContentBlockParam[], thinking.blocks)
			messageWithTs.thinkingPrefix = thinking.prefix
		} else if (reasoning && !reasoningDetails) {
			content = insertBlockBeforeContent(buildReasoningBlock(reasoning, reasoningSummary ?? []), content)
		} else if (reasoningData?.encrypted_content) {
			// OpenAI Native encrypted reasoning
			content = insertBlockBeforeContent(
				buildEncryptedReasoningBlock(reasoningData.encrypted_content, reasoningData.id),
				content,
			)
		}

		// Gemini (the only handler with getThoughtSignatures): each signature is its own content
		// block so its converter can put it back on the part it came on.
		for (const signatureBlock of handler.getThoughtSignatures?.() ?? []) {
			content = insertBlockAfterContent(signatureBlock, content)
		}

		messageWithTs.content = content
		return messageWithTs as ApiMessage
	}

	/**
	 * Build the user message, validating tool_result IDs and converting
	 * orphaned tool_results to text content when the previous effective
	 * message is not an assistant message.
	 */
	private processUserMessage(message: Anthropic.UserMessageParam): ApiMessage {
		// For user messages, validate tool_result IDs ONLY when the immediately previous *effective*
		// message is an assistant message.
		//
		// If the previous effective message is also a user message (e.g., summary + a new user message),
		// validating against any earlier assistant message can incorrectly inject placeholder tool_results.
		const effectiveHistoryForValidation = getEffectiveApiHistory(this.access.apiConversationHistory)
		const lastEffective = effectiveHistoryForValidation[effectiveHistoryForValidation.length - 1]
		const historyForValidation = lastEffective?.role === "assistant" ? effectiveHistoryForValidation : []

		// If the previous effective message is NOT an assistant, convert tool_result blocks to text blocks.
		// This prevents orphaned tool_results from being filtered out by getEffectiveApiHistory.
		// This can happen when condensing occurs after the assistant sends tool_uses but before
		// the user responds - the tool_use blocks get condensed away, leaving orphaned tool_results.
		const messageToAdd = convertOrphanedToolResultsToText(message, lastEffective?.role)

		const validatedMessage = validateAndFixToolResultIds(messageToAdd, historyForValidation, (error) =>
			reportToolResultIdRepair(this.access as unknown as ErrorReportTask, error),
		)
		return { ...validatedMessage, ts: Date.now() }
	}

	async overwriteApiConversationHistory(newHistory: ApiMessage[]) {
		this.access.apiConversationHistory = newHistory
		if (newHistory.some((message) => hasImageBlock(message.content))) {
			await this.fitImagesInPlace(newHistory, await this.currentImageLimits())
		}
		await this.saveApiConversationHistory()
	}

	/**
	 * Images are fitted to the current model on every write to the history:
	 * pasted images, MCP results and feedback arrive unchecked, a resumed task
	 * may hold images stored before, and a mode switch or a refusal may bring
	 * smaller limits. A model that takes no images still gets the format fixed:
	 * the history outlives a mode switch.
	 */
	private async currentImageLimits(): Promise<ImageLimits> {
		const state = await this.access.providerRef.deref()?.getState()
		const limits = imageLimitsForModel(
			this.access.api.getModel().info,
			this.access.apiConfiguration,
			state?.maxImageFileSize ?? SETTINGS_DEFAULTS.maxImageFileSize,
		)
		this.historyImageLimits = JSON.stringify(limits)
		return limits
	}

	/** Fits the images of `messages` to `limits`, replacing each message's content in place. */
	private async fitImagesInPlace(messages: { content: string | { type: string }[] }[], limits: ImageLimits) {
		await Promise.all(
			messages.map(async (message) => {
				if (Array.isArray(message.content) && hasImageBlock(message.content)) {
					message.content = await fitImageBlocks(message.content, limits)
				}
			}),
		)
	}

	/** `message` with its images fitted; the whole history too when the limits changed since it was fitted. */
	private async fitImagesOfNewMessage<M extends { content: string | { type: string }[] }>(message: M): Promise<M> {
		const history = this.access.apiConversationHistory
		if (!hasImageBlock(message.content) && !history.some((stored) => hasImageBlock(stored.content))) {
			return message
		}
		const fittedTo = this.historyImageLimits
		const limits = await this.currentImageLimits()
		await this.fitImagesInPlace(this.historyImageLimits === fittedTo ? [message] : [...history, message], limits)
		return message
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
	async flushPendingToolResultsToHistory(): Promise<boolean> {
		// Only flush if there's actually pending content to save
		if (this.access.userMessageContent.length === 0) {
			return true
		}

		await this.waitForAssistantMessage()

		// If task was aborted while waiting, don't flush
		if (this.access.abort) {
			return false
		}

		// Persist the spill previews, not the inline text they replace: the
		// artifacts are written asynchronously.
		await this.access.settlePendingToolResultSpills()

		const builtMessage = this.buildUserMessageWithToolResults()
		if (!builtMessage) {
			return true
		}
		const userMessage = await this.fitImagesOfNewMessage(builtMessage)

		this.access.apiConversationHistory.push(userMessage as ApiMessage)

		const saved = await this.saveApiConversationHistory()

		if (saved) {
			// Clear the pending content since it's now saved
			this.access.userMessageContent = []
		} else {
			this.handleFlushFailure()
		}

		return saved
	}

	/**
	 * Wait for the assistant message to be saved to API history first.
	 * Without this, tool_result blocks would appear BEFORE tool_use blocks in the
	 * conversation history, causing API errors like:
	 * "unexpected `tool_use_id` found in `tool_result` blocks"
	 */
	private async waitForAssistantMessage(): Promise<void> {
		if (this.access.assistantMessageSavedToHistory) {
			return
		}

		await pWaitFor(() => this.access.assistantMessageSavedToHistory || this.access.abort, {
			interval: 50,
			timeout: 30_000, // 30 second timeout as safety net
		}).catch(() => {
			// If timeout or abort, log and proceed anyway to avoid hanging
			logger.warn(
				`[Task#${this.access.taskId}] flushPendingToolResultsToHistory: timed out waiting for assistant message to be saved`,
			)
		})
	}

	/**
	 * Construct the user message from pending tool results, validating
	 * tool_result IDs against the effective API history.
	 * Returns null if there are no pending results to build from.
	 */
	private buildUserMessageWithToolResults(): (Anthropic.MessageParam & { ts: number }) | null {
		// Re-check in case content was cleared while waiting
		if (this.access.userMessageContent.length === 0) {
			return null
		}

		const userMessage: Anthropic.MessageParam = {
			role: "user",
			content: this.access.userMessageContent,
		}

		// Validate and fix tool_result IDs when the previous *effective* message is an assistant message.
		const effectiveHistoryForValidation = getEffectiveApiHistory(this.access.apiConversationHistory)
		const lastEffective = effectiveHistoryForValidation[effectiveHistoryForValidation.length - 1]
		const historyForValidation = lastEffective?.role === "assistant" ? effectiveHistoryForValidation : []
		const validatedMessage = validateAndFixToolResultIds(userMessage, historyForValidation, (error) =>
			reportToolResultIdRepair(this.access as unknown as ErrorReportTask, error),
		)

		return { ...validatedMessage, ts: Date.now() }
	}

	/**
	 * Handle a save failure during flush: retain pending content in memory
	 * and log a warning.
	 */
	private handleFlushFailure(): void {
		logger.warn(
			`[Task#${this.access.taskId}] flushPendingToolResultsToHistory: save failed, retaining pending tool results in memory`,
		)
	}

	async saveApiConversationHistory(): Promise<boolean> {
		const write = this.saveApiChain.then(() => this.writeApiConversationHistory())
		this.saveApiChain = write
		return write
	}

	/**
	 * Serialize messages synchronously with V8's native JSON.stringify (avoiding
	 * a full structuredClone of multi-MB histories) and write the snapshot
	 * atomically. Falls back to streaming safeWriteJson (JsonStreamStringify)
	 * only if JSON.stringify throws RangeError (e.g. max V8 string length).
	 */
	private async writeMessagesAtomically(
		kind: "apiHistory" | "uiMessages",
		fileName: string,
		messages: ApiMessage[] | ClineMessage[],
	): Promise<void> {
		perfCounters.recordSave(kind, messages)
		let serialized: string | undefined
		let rangeErrorFallback = false
		try {
			serialized = JSON.stringify(messages)
		} catch (error) {
			if (!(error instanceof RangeError)) {
				throw error
			}
			rangeErrorFallback = true
		}

		const taskDir = await getTaskDirectoryPath(this.access.globalStoragePath, this.access.taskId)
		const filePath = path.join(taskDir, fileName)

		if (rangeErrorFallback) {
			await safeWriteJson(filePath, structuredClone(messages))
			return
		}

		await fs.mkdir(taskDir, { recursive: true })
		await writeFileAtomic(filePath, serialized!)
	}

	private async writeApiConversationHistory(): Promise<boolean> {
		try {
			await this.writeMessagesAtomically(
				"apiHistory",
				GlobalFileNames.apiConversationHistory,
				this.access.apiConversationHistory,
			)
			return true
		} catch (error) {
			logger.error("Failed to save API conversation history:", error)
			return false
		}
	}

	/**
	 * Public wrapper to retry saving the API conversation history.
	 * Uses exponential backoff: up to 3 attempts with delays of 100 ms, 500 ms, 1500 ms.
	 * Used by delegation flow when flushPendingToolResultsToHistory reports failure.
	 */
	async retrySaveApiConversationHistory(): Promise<boolean> {
		const delays = [100, 500, 1500]

		for (let attempt = 0; attempt < delays.length; attempt++) {
			await new Promise<void>((resolve) => setTimeout(resolve, delays[attempt]))
			logger.warn(
				`[Task#${this.access.taskId}] retrySaveApiConversationHistory: retry attempt ${attempt + 1}/${delays.length}`,
			)

			const success = await this.saveApiConversationHistory()

			if (success) {
				return true
			}
		}

		return false
	}

	// Cline Messages

	/** Whether this task is the one the chat view shows (not one working off screen). */
	private isOnScreen(): boolean {
		return this.access.providerRef.deref()?.getCurrentTask()?.taskId === this.access.taskId
	}

	async getSavedClineMessages(): Promise<ClineMessage[]> {
		return readTaskMessages({ taskId: this.access.taskId, globalStoragePath: this.access.globalStoragePath })
	}

	async addToClineMessages(message: ClineMessage) {
		this.releaseHeldPartialPost()
		if (message.partial === true) {
			// Its first post; the next updates wait for the interval.
			this.lastPartialPost = { message, at: Date.now() }
		}
		this.access.clineMessages.push(message)
		const provider = this.access.providerRef.deref()
		if (!this.access.isBackground) {
			// A view that accepts it gets the new message alone (CORE-R7); any
			// other view (the CLI), or one that may be out of step, gets the
			// state push with the whole message list. Neither carries taskHistory:
			// the webview keeps it in memory and follows taskHistoryItemUpdated.
			// A task working off screen posts nothing: the state push carries
			// only the task on screen, and reopening this task pushes its list.
			if (this.isOnScreen()) {
				const sentAlone = (await provider?.postClineMessageAdded?.(this.access, message)) ?? false
				if (!sentAlone) {
					await provider?.postStateToWebviewWithoutTaskHistory()
				}
			}
		} else if (provider?.subagentRegistry.isWatched(this.access.taskId)) {
			// A background task's messages never ride the state push (state
			// carries only the CURRENT task's messages). Stream new messages
			// to a subscribed subagent tail instead; unwatched background
			// tasks post nothing.
			await provider.postMessageToWebview({
				type: "messageUpdated",
				sourceTaskId: this.access.taskId,
				clineMessage: message,
			})
		}
		this.access.emit(TumbleCodeEventName.Message, { action: "created", message })
		await this.saveClineMessages()

		const shouldCaptureMessage = message.partial !== true && CloudService.isEnabled()

		if (shouldCaptureMessage) {
			CloudService.instance.captureEvent({
				event: TelemetryEventName.TASK_MESSAGE,
				properties: { taskId: this.access.taskId, message },
			})
			// Track that this message has been synced to cloud
			this.access.cloudSyncedMessageTimestamps.add(message.ts)
		}
	}

	/**
	 * Shows the webview a message this task changed in place without posting
	 * it (see ClineProvider.postEditedClineMessage). No Message event, no
	 * cloud capture: those follow the message's own add and updates.
	 */
	async postEditedClineMessage(message: ClineMessage): Promise<void> {
		// Posted even when it is this message: a view that does not take edited
		// messages (the CLI) still gets the text it was holding back.
		this.releaseHeldPartialPost()
		if (this.access.isBackground) {
			return
		}
		await this.access.providerRef.deref()?.postEditedClineMessage?.(this.access, message)
	}

	async overwriteClineMessages(newMessages: ClineMessage[]) {
		// The state push below carries the new list.
		this.dropHeldPartialPost()
		this.access.clineMessages = newMessages
		this.access.restoreTodoListForTask()

		// Push the new message set to the webview *before* persisting. On task
		// resume the chat view depends on this state push to render the loaded
		// conversation; without it the user only ever sees the trailing
		// resume_task ask added later by ask(), and tab-switching to chat shows
		// an empty (or stale) message list.
		if (!this.access.isBackground && this.isOnScreen()) {
			await this.access.providerRef.deref()?.postStateToWebviewWithoutTaskHistory()
		}

		await this.flushClineMessages()

		// When overwriting messages (e.g., during task resume), repopulate the cloud sync tracking Set
		// with timestamps from all non-partial messages to prevent re-syncing previously synced messages
		this.access.cloudSyncedMessageTimestamps.clear()
		for (const msg of newMessages) {
			if (msg.partial !== true) {
				this.access.cloudSyncedMessageTimestamps.add(msg.ts)
			}
		}
	}

	async updateClineMessage(message: ClineMessage) {
		if (message.partial === true) {
			await this.postPartialUpdate(message)
		} else {
			// A held update of this message is superseded by this post.
			this.releaseHeldPartialPost(message)
			await this.postMessageUpdated(message)
		}
		this.access.emit(TumbleCodeEventName.Message, { action: "updated", message })

		// Check if we should sync to cloud and haven't already synced this message
		const shouldCaptureMessage = message.partial !== true && CloudService.isEnabled()
		const hasNotBeenSynced = !this.access.cloudSyncedMessageTimestamps.has(message.ts)

		if (shouldCaptureMessage && hasNotBeenSynced) {
			CloudService.instance.captureEvent({
				event: TelemetryEventName.TASK_MESSAGE,
				properties: { taskId: this.access.taskId, message },
			})
			// Track that this message has been synced to cloud
			this.access.cloudSyncedMessageTimestamps.add(message.ts)
		}
	}

	/**
	 * Posts a partial update at once when it is the first of its message or the
	 * interval has passed since the last post; otherwise holds it back until the
	 * interval ends. The held message is the live object, so the post carries
	 * the text it has by then.
	 */
	private async postPartialUpdate(message: ClineMessage): Promise<void> {
		if (this.heldPartialPost?.message === message) {
			return
		}
		this.releaseHeldPartialPost()

		const now = Date.now()
		const last = this.lastPartialPost
		if (last?.message === message && now - last.at < PARTIAL_UPDATE_POST_INTERVAL_MS) {
			const timer = setTimeout(
				() => this.releaseHeldPartialPost(),
				last.at + PARTIAL_UPDATE_POST_INTERVAL_MS - now,
			)
			timer.unref?.()
			this.heldPartialPost = { message, timer }
			return
		}

		this.lastPartialPost = { message, at: now }
		await this.postMessageUpdated(message)
	}

	/** Posts the held partial update now, unless it is `supersededBy`, whose own post carries it. */
	private releaseHeldPartialPost(supersededBy?: ClineMessage): void {
		const held = this.heldPartialPost
		this.dropHeldPartialPost()
		if (!held || held.message === supersededBy) {
			return
		}
		this.lastPartialPost = { message: held.message, at: Date.now() }
		void this.postMessageUpdated(held.message)
	}

	/** Forgets the held partial update and its timer (also when the task is disposed). */
	dropHeldPartialPost(): void {
		if (this.heldPartialPost) {
			clearTimeout(this.heldPartialPost.timer)
			this.heldPartialPost = undefined
		}
	}

	/**
	 * Posts `message` to the view showing this task, tagged with the task so the
	 * webview can route it: the task on screen to the main chat, a watched
	 * subagent to its live tail. Unwatched background tasks and tasks working off
	 * screen post nothing (the webview would drop them anyway, after the trip).
	 */
	private async postMessageUpdated(message: ClineMessage): Promise<void> {
		const provider = this.access.providerRef.deref()
		const isWatched = this.access.isBackground && provider?.subagentRegistry.isWatched(this.access.taskId)
		if ((!this.access.isBackground && this.isOnScreen()) || isWatched) {
			await provider?.postMessageToWebview({
				type: "messageUpdated",
				sourceTaskId: this.access.taskId,
				clineMessage: message,
			})
		}
	}

	/**
	 * Persists `ui_messages.json` and refreshes the history item.
	 *
	 * Every added and every finished message calls this, and each write carries
	 * the whole list, so while the task streams the writes are coalesced (CORE-R7
	 * step 4): the call returns at once and one write runs after
	 * {@link CLINE_MESSAGES_SAVE_IDLE_MS} of quiet, at least every
	 * {@link CLINE_MESSAGES_SAVE_MAX_WAIT_MS}. The task's first write (it creates
	 * the history item that delegation and cancel read) and every write after the
	 * task was aborted or abandoned run at once, as before. An ask that waits for
	 * the user and `dispose` flush a pending write. The webview pushes, the
	 * `Message` events and the cloud `TASK_MESSAGE` captures are not affected:
	 * they happen per message in `addToClineMessages` / `updateClineMessage`.
	 */
	async saveClineMessages(): Promise<boolean> {
		if (!this.hasWrittenClineMessages || this.isAbortedOrAbandoned()) {
			return this.flushClineMessages()
		}

		this.scheduleClineMessagesSave()
		return true
	}

	/** Writes `ui_messages.json` now (after any write in flight) and cancels a pending coalesced write. */
	async flushClineMessages(): Promise<boolean> {
		this.cancelPendingSave()
		return this.queueClineMessagesWrite()
	}

	/**
	 * For `dispose`: a pending coalesced write of a live task runs now instead of
	 * being lost. An aborted task's abort path writes the final list itself.
	 */
	flushPendingSave(): void {
		if (!this.pendingSave) {
			return
		}

		this.cancelPendingSave()

		if (!this.isAbortedOrAbandoned()) {
			void this.queueClineMessagesWrite()
		}
	}

	private isAbortedOrAbandoned(): boolean {
		return this.access.abort || this.access.abandoned === true
	}

	private scheduleClineMessagesSave(): void {
		const fire = () => {
			this.cancelPendingSave()
			// The abort path (TaskLifecycle.cleanupAbort) writes the final list. A
			// write landing after it could re-stamp a history status that the
			// delegation flow set in between, so a write the abort overtook is dropped.
			if (this.isAbortedOrAbandoned()) {
				return
			}
			void this.queueClineMessagesWrite()
		}

		if (this.pendingSave) {
			clearTimeout(this.pendingSave.idle)
			this.pendingSave.idle = setTimeout(fire, CLINE_MESSAGES_SAVE_IDLE_MS)
			this.pendingSave.idle.unref?.()
			return
		}

		const idle = setTimeout(fire, CLINE_MESSAGES_SAVE_IDLE_MS)
		const maxWait = setTimeout(fire, CLINE_MESSAGES_SAVE_MAX_WAIT_MS)
		idle.unref?.()
		maxWait.unref?.()
		this.pendingSave = { idle, maxWait }
		historiesWithPendingSave.add(this)
	}

	private cancelPendingSave(): void {
		if (this.pendingSave) {
			clearTimeout(this.pendingSave.idle)
			clearTimeout(this.pendingSave.maxWait)
			this.pendingSave = undefined
		}
		historiesWithPendingSave.delete(this)
	}

	private queueClineMessagesWrite(): Promise<boolean> {
		const write = this.saveChain.then(() => this.writeClineMessages())
		this.saveChain = write
		return write
	}

	private async writeClineMessages(): Promise<boolean> {
		try {
			// Guard: if the in-memory array is empty but the on-disk file already
			// holds messages, persisting now would wipe a real conversation and
			// poison the history-item title with "No messages". This can happen
			// when abortTask fires during the brief window where startTask has
			// reset clineMessages but the first say() has not yet replenished it,
			// or when a provider error tears the task down before reconstruction.
			if (this.access.clineMessages.length === 0) {
				const persisted = await readTaskMessages({
					taskId: this.access.taskId,
					globalStoragePath: this.access.globalStoragePath,
				})
				if (persisted.length > 0) {
					return true
				}
			}

			await this.writeMessagesAtomically("uiMessages", GlobalFileNames.uiMessages, this.access.clineMessages)

			this.hasWrittenClineMessages = true

			const historyItem = await this.emitTokenUsageUpdate()
			if (!this.access.isBackground || this.access.historyLineage) {
				await this.updateProviderTaskHistory(historyItem)
			}

			return true
		} catch (error) {
			logger.error("Failed to save task messages:", error)
			return false
		}
	}

	/**
	 * Compute and emit token/tool usage updates using the debounced function.
	 * Awaits taskApiConfigReady if the API config name is not yet set,
	 * then computes taskMetadata and calls debouncedEmitTokenUsage.
	 * Returns the historyItem for the provider to update its task history.
	 */
	private async emitTokenUsageUpdate(): Promise<HistoryItem> {
		if (this.access._taskApiConfigName === undefined) {
			await this.access.taskApiConfigReady
		}

		const lineage = this.access.historyLineage
		const { historyItem, tokenUsage } = await taskMetadata({
			taskId: this.access.taskId,
			rootTaskId: this.access.rootTaskId ?? lineage?.rootTaskId,
			parentTaskId: this.access.parentTaskId ?? lineage?.parentTaskId,
			taskNumber: this.access.taskNumber,
			messages: this.access.clineMessages,
			globalStoragePath: this.access.globalStoragePath,
			workspace: lineage?.workspace ?? this.access.cwd,
			isSubagent: lineage !== undefined,
			mode: this.access._taskMode || defaultModeSlug, // Use the task's own mode, not the current provider mode.
			apiConfigName: this.access._taskApiConfigName, // Use the task's own provider profile, not the current provider profile.
			initialStatus: this.access.initialStatus,
		})

		// Emit token/tool usage updates using debounced function
		// The debounce with maxWait ensures:
		// - Immediate first emit (leading: true)
		// - At most one emit per interval during rapid updates (maxWait)
		// - Final state is emitted when updates stop (trailing: true)
		this.access.debouncedEmitTokenUsage(tokenUsage, this.access.toolUsage)

		return historyItem
	}

	/**
	 * Update the provider's task history by pushing the latest history item.
	 */
	private async updateProviderTaskHistory(historyItem: HistoryItem): Promise<void> {
		await this.access.providerRef.deref()?.updateTaskHistory(historyItem)
	}

	findMessageByTimestamp(ts: number): ClineMessage | undefined {
		for (let i = this.access.clineMessages.length - 1; i >= 0; i--) {
			if (this.access.clineMessages[i].ts === ts) {
				return this.access.clineMessages[i]
			}
		}

		return undefined
	}
}
