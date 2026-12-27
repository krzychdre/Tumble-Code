import * as vscode from "vscode"

import {
	type ClineMessage,
	type CreateTaskOptions,
	type ExtensionMessage,
	type HistoryItem,
	type TaskProviderEvents,
	type TodoItem,
	TumbleCodeEventName,
} from "@tumble-code/types"

import type { Mode } from "../../shared/modes"
import type { Task } from "../task/Task"
import type { ApiMessage, TaskHistoryStore } from "../task-persistence"
import { readApiMessages, saveApiMessages, saveTaskMessages } from "../task-persistence"
import { readTaskMessages } from "../task-persistence/taskMessages"
import { findLastNewTaskToolUse, hasToolResultFor, injectSubtaskResultIntoParentHistories } from "./delegationHistory"
import { logger } from "../../utils/logging"
import type { CurrentTaskHostMember, PostMessageHostMember, UpdateTaskHistoryHostMember } from "./host-groups"

/**
 * What the delegation state machine needs from its provider. The member names
 * match ClineProvider's, so the provider hands in closures over itself and a
 * test can hand in a plain object.
 */
export interface DelegationHost extends CurrentTaskHostMember, PostMessageHostMember, UpdateTaskHistoryHostMember {
	readonly isViewLaunched: boolean
	readonly contextProxy: { readonly globalStorageUri: { readonly fsPath: string } }
	/** Marks the provider's own store writes so the store's change echo is suppressed. */
	readonly taskHistoryOrigin?: symbol
	getTaskHistoryStore(): Promise<Pick<TaskHistoryStore, "get" | "atomicReadAndUpdate">>
	/** Throws "Task not found" for an unknown id. */
	getHistoryItem(id: string): Promise<HistoryItem>
	getCurrentTaskStack(): string[]
	clearCurrentTask(options?: { skipDelegationRepair?: boolean }): Promise<void>
	createTask(text?: string, images?: string[], parentTask?: Task, options?: CreateTaskOptions): Promise<Task>
	createTaskWithHistoryItem(item: HistoryItem, options?: { startTask?: boolean }): Promise<Task>
	handleModeSwitch(mode: Mode): Promise<void>
	/** The live instance of a task: on screen or working off screen (see TaskSlot). */
	getLiveTaskInstance(taskId: string): Task | undefined
	destroyDetachedTasks(taskIds: string[], options?: { skipDelegationRepair?: boolean }): Promise<void>
	/** The off-screen counterparts of createTask (child) and createTaskWithHistoryItem (resumed parent). */
	createDetachedChildTask(text: string, parentTask: Task, mode: string, options: CreateTaskOptions): Promise<Task>
	createDetachedTaskFromHistory(item: HistoryItem): Promise<Task>
	emit<K extends keyof TaskProviderEvents>(event: K, ...args: TaskProviderEvents[K]): boolean
	/** Shows an organization allow-list rejection; returns whether `error` was one. */
	showAllowListViolation(error: unknown): boolean
}

/**
 * The completion gate: does this parent still wait for this child?
 *
 * `awaitingChildId` is the authoritative signal: it is set only by
 * {@link DelegationService.delegate} and {@link DelegationService.reattach}
 * and cleared by every genuine detach. The status is deliberately not
 * required to be "delegated" (only "completed" is rejected): a late
 * background usage-drain save on the disposed parent can flip the status
 * "delegated" to "active" while keeping `awaitingChildId`. See
 * ai_plans/archive/2026-06/2026-06-08_delegated-subtask-no-return.md.
 */
export function parentAwaitsChild(parent: HistoryItem | undefined, childTaskId: string): boolean {
	return parent?.awaitingChildId === childTaskId && parent?.status !== "completed"
}

/**
 * The delegation state machine between a parent task and the child it opened
 * with `new_task`. The state lives on the parent's `HistoryItem`:
 *
 * | transition   | parent before                                | parent after                                        |
 * | ------------ | -------------------------------------------- | --------------------------------------------------- |
 * | `delegate`   | the current task                             | delegated, awaiting and delegatedTo the child       |
 * | `detach`     | delegated, awaiting the child                | active, awaiting nothing (delegatedToId is kept)    |
 * | `reattach`   | active, awaiting nothing, delegatedTo child  | delegated, awaiting the child (with 2 more proofs)  |
 * | `complete`   | awaiting the child (see parentAwaitsChild)   | active, awaiting nothing, completedByChildId set    |
 *
 * `detach` runs when the child is removed from the stack or cancelled, so
 * the parent is not stuck waiting for a dead child; `reattach` undoes that
 * when the same child is later resumed and completes.
 */
export class DelegationService {
	/**
	 * Children whose delegated parent could not be proven detached on cancel.
	 * {@link complete} refuses to reopen a parent for any child here.
	 */
	readonly cancelledChildIds = new Set<string>()

	constructor(private readonly host: DelegationHost) {}

	/**
	 * Delegate the current task to a new child task and open the child.
	 *
	 * - Enforce single-open invariant
	 * - Persist parent delegation metadata
	 * - Emit TaskDelegated on the provider (the public API forwards it)
	 * - Create child as sole active and switch mode to child's mode
	 *
	 * A parent working off screen (the user left it) hands over off screen:
	 * its child starts off screen in its own mode, and the panel's mode,
	 * profile and slot stay with whatever the user is looking at.
	 */
	async delegate(params: {
		parentTaskId: string
		message: string
		initialTodos: TodoItem[]
		mode: string
	}): Promise<Task> {
		const { parentTaskId, message, initialTodos, mode } = params

		// 1) Resolve parent (current task, or a task working off screen)
		const { parent, onScreen } = this.resolveParentTask(parentTaskId)

		// 2) Flush pending tool results BEFORE disposing the parent
		await this.flushParentToolResults(parent, parentTaskId)

		// 3) Enforce single-open invariant by closing/disposing the parent first
		await this.closeParentBeforeDelegation(parentTaskId, onScreen)

		// 4) Switch mode (on screen) and create child with startTask: false
		const child = await this.createChildForDelegation(parent, message, initialTodos, mode, onScreen)

		// 5) Persist parent delegation metadata BEFORE the child starts writing
		await this.persistParentDelegationMetadata(parentTaskId, child.taskId)

		// 6) Start the child task now that parent metadata is safely persisted
		child.start()

		// 7) Emit TaskDelegated (provider-level)
		try {
			this.host.emit(TumbleCodeEventName.TaskDelegated, parentTaskId, child.taskId)
		} catch {
			// non-fatal
		}

		return child
	}

	private resolveParentTask(parentTaskId: string): { parent: Task; onScreen: boolean } {
		const current = this.host.getCurrentTask()
		const parent = current?.taskId === parentTaskId ? current : this.host.getLiveTaskInstance(parentTaskId)
		if (!parent) {
			throw new Error(
				current
					? `[delegateParentAndOpenChild] Parent mismatch: expected ${parentTaskId}, current ${current.taskId}`
					: "[delegateParentAndOpenChild] No current task",
			)
		}
		return { parent, onScreen: parent === current }
	}

	private async flushParentToolResults(parent: Task, parentTaskId: string): Promise<void> {
		// When tools are called before new_task, their tool_result blocks are in
		// userMessageContent but not yet saved to API history. Flushing prevents
		// 400 errors (missing tool_result for tool_use blocks) when the parent resumes.
		try {
			const flushSuccess = await parent.flushPendingToolResultsToHistory()

			if (!flushSuccess) {
				logger.warn(`[delegateParentAndOpenChild] Flush failed for parent ${parentTaskId}, retrying...`)
				const retrySuccess = await parent.retrySaveApiConversationHistory()

				if (!retrySuccess) {
					logger.error(
						`[delegateParentAndOpenChild] CRITICAL: Parent ${parentTaskId} API history not persisted to disk. Child return may produce stale state.`,
					)
					vscode.window.showWarningMessage(
						"Warning: Parent task state could not be saved. The parent task may lose recent context when resumed.",
					)
				}
			}
		} catch (error) {
			logger.warn(
				`[delegateParentAndOpenChild] Error flushing pending tool results (non-fatal): ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}
	}

	private async closeParentBeforeDelegation(parentTaskId: string, onScreen: boolean): Promise<void> {
		try {
			if (onScreen) {
				await this.host.clearCurrentTask({ skipDelegationRepair: true })
			} else {
				await this.host.destroyDetachedTasks([parentTaskId], { skipDelegationRepair: true })
			}
		} catch (error) {
			logger.warn(
				`[delegateParentAndOpenChild] Error during parent disposal (non-fatal): ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
		}
	}

	private async createChildForDelegation(
		parent: Task,
		message: string,
		initialTodos: TodoItem[],
		mode: string,
		onScreen: boolean,
	): Promise<Task> {
		// Mode switch must happen before createTask() so Task initializes with the
		// child's mode. An off-screen child receives its mode as a task option instead.
		if (onScreen) {
			try {
				await this.host.handleModeSwitch(mode)
			} catch (e) {
				logger.warn(
					`[delegateParentAndOpenChild] handleModeSwitch failed for mode '${mode}': ${
						(e as Error)?.message ?? String(e)
					}`,
				)
			}
		}

		// startTask: false prevents the child's first save from racing with step 5's
		// atomicReadAndUpdate on the parent's history_item.json.
		const childOptions = { initialTodos, initialStatus: "active" as const, startTask: false }
		return onScreen
			? await this.host.createTask(message, undefined, parent, childOptions)
			: await this.host.createDetachedChildTask(message, parent, mode, childOptions)
	}

	private async persistParentDelegationMetadata(parentTaskId: string, childTaskId: string): Promise<void> {
		// atomicReadAndUpdate keeps read+write under a single lock acquisition.
		// Self-originated writes suppress the store's echo; we push a targeted update.
		try {
			const taskHistoryStore = await this.host.getTaskHistoryStore()
			await taskHistoryStore.atomicReadAndUpdate(
				parentTaskId,
				(historyItem) => {
					const childIds = Array.from(new Set([...(historyItem.childIds ?? []), childTaskId]))
					return {
						...historyItem,
						status: "delegated",
						delegatedToId: childTaskId,
						awaitingChildId: childTaskId,
						childIds,
					}
				},
				this.host.taskHistoryOrigin,
			)
			if (this.host.isViewLaunched) {
				const updatedItem = taskHistoryStore.get(parentTaskId)
				if (updatedItem) {
					await this.host.postMessageToWebview({
						type: "taskHistoryItemUpdated",
						taskHistoryItem: updatedItem,
					})
				}
			}
		} catch (err) {
			logger.error(
				`[delegateParentAndOpenChild] Failed to persist parent metadata for ${parentTaskId} -> ${childTaskId}: ${
					(err as Error)?.message ?? String(err)
				}`,
			)
		}
	}

	/**
	 * Detach a parent from a child that went away (removed from the stack or
	 * cancelled): "delegated" awaiting this child becomes "active" awaiting
	 * nothing, so the parent is resumable from the history list instead of
	 * stuck waiting for a dead child. Returns whether the parent was detached.
	 * Throws when the parent cannot be read or written; callers decide whether
	 * that is fatal.
	 */
	async detach(parentTaskId: string, childTaskId: string): Promise<boolean> {
		const parentHistory = await this.host.getHistoryItem(parentTaskId)

		if (parentHistory?.status !== "delegated" || parentHistory?.awaitingChildId !== childTaskId) {
			return false
		}

		// A child that delegated in turn to a task still working (off screen)
		// did not go away: only a view of it closed. Its parent keeps waiting.
		const childHistory = await this.host.getHistoryItem(childTaskId).catch(() => undefined)
		if (childHistory?.awaitingChildId && this.host.getLiveTaskInstance(childHistory.awaitingChildId)) {
			return false
		}

		await this.host.updateTaskHistory({
			...parentHistory,
			status: "active",
			awaitingChildId: undefined,
		})
		return true
	}

	/**
	 * The cancel path of {@link detach}. Returns the child's history item to
	 * rehydrate and whether its parent/root task references must be dropped.
	 *
	 * Fail closed: if the parent cannot be proven detached, the child is made
	 * standalone (persisted without parent/root ids) and fenced in
	 * {@link cancelledChildIds}, so a later completion cannot reopen a stale
	 * delegated parent, even after a provider reload. Rethrows only when that
	 * standalone state cannot be persisted either.
	 */
	async detachOnCancel(
		childTaskId: string,
		parentTaskId: string,
		childHistory: HistoryItem,
	): Promise<{ dropLineage: boolean; childHistory: HistoryItem }> {
		try {
			if (!(await this.detach(parentTaskId, childTaskId))) {
				return { dropLineage: false, childHistory }
			}

			logger.info(
				`[cancelTask] Detached delegated parent ${parentTaskId}: delegated → active (child ${childTaskId} cancelled)`,
			)
			// Clear any stale fail-closed entry from a prior failed cancel attempt.
			this.cancelledChildIds.delete(childTaskId)
			return { dropLineage: true, childHistory }
		} catch (error) {
			this.cancelledChildIds.add(childTaskId)
			const standalone: HistoryItem = {
				...childHistory,
				parentTaskId: undefined,
				rootTaskId: undefined,
			}
			try {
				await this.host.updateTaskHistory(standalone)
			} catch (historyError) {
				logger.error(
					`[cancelTask] Failed to persist standalone child state for ${childTaskId}: ${
						historyError instanceof Error ? historyError.message : String(historyError)
					}`,
				)
				throw historyError
			}
			logger.error(
				`[cancelTask] Failed to detach delegated parent for ${childTaskId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
			return { dropLineage: true, childHistory: standalone }
		}
	}

	/**
	 * Attempt to re-attach a detached parent when its cancelled/resumed child later completes.
	 *
	 * Both `cancelTask` and `clearCurrentTask` deliberately detach the parent
	 * (status → "active", awaitingChildId → undefined) so the parent is not stuck
	 * waiting for a dead child. But if the child is later resumed and completes,
	 * nothing re-establishes delegation, so the child falls through to standalone
	 * completion instead of returning its result to the parent.
	 *
	 * This method re-stamps the parent `{status: "delegated", awaitingChildId: childTaskId}`
	 * ONLY when ALL five evidence conditions hold (see ai_plans/archive/2026-07/2026-07-12_delegated-child-return-after-cancel.md):
	 *   1. parentHistory.status === "active" (not completed; not already delegated to someone else);
	 *   2. parentHistory.awaitingChildId === undefined (no live delegation);
	 *   3. parentHistory.delegatedToId === childTaskId (the parent's LAST delegation was to THIS child);
	 *   4. parent is not currently open in the task stack (user is not actively working in it);
	 *   5. untouched-tail proof: the parent's persisted API messages still end frozen at the
	 *      delegation: the last `new_task` tool_use has NO tool_result answering it in any
	 *      later message (same backward scan as {@link complete}).
	 *
	 * Returns true on successful re-attach, false otherwise (never throws).
	 */
	async reattach(parentTaskId: string, childTaskId: string): Promise<boolean> {
		try {
			// 1-3: Load parent history and check the three metadata conditions.
			const parentHistory = await this.host.getHistoryItem(parentTaskId)

			if (parentHistory.status !== "active") {
				logger.debug(
					`[tryReattachDelegatedParent] Rejecting: parent ${parentTaskId} status is "${parentHistory.status}", not "active"`,
				)
				return false
			}

			if (parentHistory.awaitingChildId !== undefined) {
				logger.debug(
					`[tryReattachDelegatedParent] Rejecting: parent ${parentTaskId} already has awaitingChildId="${parentHistory.awaitingChildId}"`,
				)
				return false
			}

			if (parentHistory.delegatedToId !== childTaskId) {
				logger.debug(
					`[tryReattachDelegatedParent] Rejecting: parent ${parentTaskId} delegatedToId="${parentHistory.delegatedToId}" !== child "${childTaskId}"`,
				)
				return false
			}

			// 4: Parent must not be currently open in the task stack.
			const stackIds = this.host.getCurrentTaskStack()
			if (stackIds.includes(parentTaskId)) {
				logger.debug(
					`[tryReattachDelegatedParent] Rejecting: parent ${parentTaskId} is currently open in the task stack [${stackIds.join(", ")}]`,
				)
				return false
			}

			// 5: Untouched-tail proof: read the parent's persisted API messages and scan
			//    backward for the last `new_task` tool_use, then verify NO later message
			//    contains a `tool_result` with that tool_use_id.
			let parentApiMessages: ApiMessage[] = []
			try {
				parentApiMessages = await readApiMessages({
					taskId: parentTaskId,
					globalStoragePath: this.host.contextProxy.globalStorageUri.fsPath,
				})
			} catch (readErr) {
				logger.warn(
					`[tryReattachDelegatedParent] Rejecting: failed to read parent API messages for ${parentTaskId}: ${
						readErr instanceof Error ? readErr.message : String(readErr)
					}`,
				)
				return false
			}

			// Same backward scan as complete().
			const lastNewTask = findLastNewTaskToolUse(parentApiMessages)

			if (!lastNewTask) {
				logger.debug(
					`[tryReattachDelegatedParent] Rejecting: no new_task tool_use found in parent ${parentTaskId} API history (cannot prove frozen state)`,
				)
				return false
			}

			// Scan ALL messages AFTER the tool_use for a matching tool_result.
			const { toolUseId, messageIndex } = lastNewTask
			if (hasToolResultFor(parentApiMessages, toolUseId, messageIndex)) {
				logger.debug(
					`[tryReattachDelegatedParent] Rejecting: parent ${parentTaskId} already has a tool_result for new_task tool_use_id="${toolUseId}" (parent was resumed)`,
				)
				return false
			}

			// All five conditions hold: re-attach.
			await this.host.updateTaskHistory({
				...parentHistory,
				status: "delegated",
				awaitingChildId: childTaskId,
			})

			logger.info(
				`[tryReattachDelegatedParent] Re-attached parent ${parentTaskId} to child ${childTaskId} (status: active → delegated, awaitingChildId: undefined → ${childTaskId})`,
			)
			return true
		} catch (err) {
			logger.error(
				`[tryReattachDelegatedParent] Error re-attaching parent ${parentTaskId} to child ${childTaskId}: ${
					err instanceof Error ? err.message : String(err)
				}`,
			)
			return false
		}
	}

	/**
	 * Complete a delegation: write the child's result into the parent's
	 * histories, close the child, mark it completed, and reopen the parent
	 * with write-back and events. Returns false when the parent no longer
	 * awaits this child (nothing is written then).
	 */
	async complete(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
		/** What the parent reads besides the child's report (childReportNotes). */
		notes: string
	}): Promise<boolean> {
		const { parentTaskId, childTaskId, completionResultSummary, notes } = params
		const globalStoragePath = this.host.contextProxy.globalStorageUri.fsPath

		// 1) Load parent from history and re-validate delegation state after approval gap
		const historyItem = await this.host.getHistoryItem(parentTaskId)
		if (this.cancelledChildIds.has(childTaskId) || !parentAwaitsChild(historyItem, childTaskId)) {
			logger.info(
				`[reopenParentFromDelegation] Aborting: parent ${parentTaskId} is no longer delegated to child ${childTaskId} ` +
					`(status=${historyItem.status}, awaitingChildId=${historyItem.awaitingChildId})`,
			)
			return false
		}

		// 2) Inject synthetic records into parent histories and persist them
		const { parentClineMessages, parentApiMessages } = await this.injectAndSaveParentResultHistories({
			parentTaskId,
			childTaskId,
			completionResultSummary,
			notes,
			globalStoragePath,
		})

		// 3) Close child (and any on-screen parent) BEFORE marking child completed
		const parentOnScreen = await this.closeActiveChildOrParent(parentTaskId, childTaskId)

		// 4) Update child metadata to "completed" after abort so it cannot be overwritten
		await this.markChildCompleted(childTaskId)

		// 5) Update parent metadata and persist BEFORE emitting completion event
		const updatedHistory = await this.markParentCompleted(historyItem, childTaskId, completionResultSummary)

		// 6) Emit TaskDelegationCompleted (provider-level)
		try {
			this.host.emit(
				TumbleCodeEventName.TaskDelegationCompleted,
				parentTaskId,
				childTaskId,
				completionResultSummary,
			)
		} catch {
			// non-fatal
		}

		// 7-9) Reopen parent, inject restored histories, resume, and emit TaskDelegationResumed
		await this.reopenParentAndResume({
			updatedHistory,
			parentTaskId,
			childTaskId,
			parentOnScreen,
			parentClineMessages,
			parentApiMessages,
		})

		this.cancelledChildIds.delete(childTaskId)
		return true
	}

	private async injectAndSaveParentResultHistories(params: {
		parentTaskId: string
		childTaskId: string
		completionResultSummary: string
		notes: string
		globalStoragePath: string
	}): Promise<{ parentClineMessages: ClineMessage[]; parentApiMessages: ApiMessage[] }> {
		const { parentTaskId, childTaskId, completionResultSummary, notes, globalStoragePath } = params

		let loadedClineMessages: ClineMessage[] = []
		try {
			loadedClineMessages = await readTaskMessages({ taskId: parentTaskId, globalStoragePath })
		} catch {
			loadedClineMessages = []
		}

		let loadedApiMessages: ApiMessage[] = []
		try {
			loadedApiMessages = await readApiMessages({ taskId: parentTaskId, globalStoragePath })
		} catch {
			loadedApiMessages = []
		}

		const { parentClineMessages, parentApiMessages } = injectSubtaskResultIntoParentHistories({
			parentClineMessages: loadedClineMessages,
			parentApiMessages: loadedApiMessages,
			childTaskId,
			completionResultSummary,
			notes,
		})

		await saveTaskMessages({ messages: parentClineMessages, taskId: parentTaskId, globalStoragePath })
		await saveApiMessages({ messages: parentApiMessages, taskId: parentTaskId, globalStoragePath })

		return { parentClineMessages, parentApiMessages }
	}

	private async closeActiveChildOrParent(parentTaskId: string, childTaskId: string): Promise<boolean> {
		// Closing BEFORE updating status prevents abortTask's saveClineMessages() from
		// overwriting child "completed" with "active" or parent "active" with "delegated".
		const current = this.host.getCurrentTask()
		const childOffScreen = current?.taskId !== childTaskId && !!this.host.getLiveTaskInstance(childTaskId)
		const parentOnScreen = !childOffScreen || current?.taskId === parentTaskId
		if (current && (current.taskId === childTaskId || current.taskId === parentTaskId)) {
			await this.host.clearCurrentTask({ skipDelegationRepair: true })
		}
		if (childOffScreen) {
			await this.host.destroyDetachedTasks([childTaskId], { skipDelegationRepair: true })
		}
		return parentOnScreen
	}

	private async markChildCompleted(childTaskId: string): Promise<void> {
		try {
			const childHistory = await this.host.getHistoryItem(childTaskId)
			await this.host.updateTaskHistory({
				...childHistory,
				status: "completed",
			})
		} catch (err) {
			logger.error(
				`[reopenParentFromDelegation] Failed to persist child completed status for ${childTaskId}: ${
					(err as Error)?.message ?? String(err)
				}`,
			)
		}
	}

	private async markParentCompleted(
		historyItem: HistoryItem,
		childTaskId: string,
		completionResultSummary: string,
	): Promise<HistoryItem> {
		const childIds = Array.from(new Set([...(historyItem.childIds ?? []), childTaskId]))
		const updatedHistory: HistoryItem = {
			...historyItem,
			status: "active",
			completedByChildId: childTaskId,
			completionResultSummary,
			awaitingChildId: undefined,
			childIds,
		}
		await this.host.updateTaskHistory(updatedHistory)
		return updatedHistory
	}

	private async reopenParentAndResume(params: {
		updatedHistory: HistoryItem
		parentTaskId: string
		childTaskId: string
		parentOnScreen: boolean
		parentClineMessages: ClineMessage[]
		parentApiMessages: ApiMessage[]
	}): Promise<void> {
		const { updatedHistory, parentTaskId, childTaskId, parentOnScreen, parentClineMessages, parentApiMessages } =
			params

		let parentInstance: Task
		try {
			parentInstance = parentOnScreen
				? await this.host.createTaskWithHistoryItem(updatedHistory, { startTask: false })
				: await this.host.createDetachedTaskFromHistory(updatedHistory)
		} catch (error) {
			// The parent's profile is no longer allowed. The child is already
			// closed and the parent's history holds the result, so the delegation
			// is complete; the parent stays closed until reopened on an allowed profile.
			if (!this.host.showAllowListViolation(error)) {
				throw error
			}
			logger.warn(`[reopenParentFromDelegation] Parent ${parentTaskId} not reopened: ${(error as Error).message}`)
			return
		}

		try {
			await parentInstance.overwriteClineMessages(parentClineMessages)
		} catch {
			// non-fatal
		}
		try {
			await parentInstance.overwriteApiConversationHistory(parentApiMessages)
		} catch {
			// non-fatal
		}

		await parentInstance.resumeAfterDelegation()

		try {
			this.host.emit(TumbleCodeEventName.TaskDelegationResumed, parentTaskId, childTaskId)
		} catch {
			// non-fatal
		}
	}
}
