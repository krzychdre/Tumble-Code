import pWaitFor from "p-wait-for"
import * as vscode from "vscode"

import type {
	ClineAsk,
	CreateTaskOptions,
	ExtensionMessage,
	HistoryItem,
	ProviderSettings,
	TumbleCodeSettings,
} from "@tumble-code/types"

import { Package } from "../../shared/package"
import { logger } from "../../utils/logging"
import type { CustomModesManager } from "../config/CustomModesManager"
import { Task } from "../task/Task"
import type { BackgroundTaskRunner } from "./BackgroundTaskRunner"
import type { ClineProvider } from "./ClineProvider"
import type { ModeProfileBinding } from "./ModeProfileBinding"
import type { PendingEditOperations } from "./PendingEditOperations"
import { panelRegistry } from "./panelRegistry"
import { profileTaskOptions } from "./profileTaskOptions"
import type { ProviderState } from "./ProviderStateBuilder"
import { rehydrateSubagents } from "./subagentBackfill"
import type { SubagentRegistry } from "./SubagentRegistry"
import type { TaskSlot } from "./TaskSlot"

/**
 * Host surface needed by {@link TaskSessionController}. Matches the members on
 * `ClineProvider` so unit tests that invoke delegating methods directly on
 * plain stand-in objects via `ClineProvider.prototype.*.call(standIn)` keep
 * working without running the provider constructor.
 */
export interface TaskSessionHost {
	readonly taskSlot: TaskSlot
	readonly subagentRegistry: SubagentRegistry
	readonly modeProfiles: Pick<ModeProfileBinding, "restoreForHistoryItem" | "getApiConfigurationForTask">
	readonly pendingEdits: Pick<PendingEditOperations, "replayInto">
	readonly customModesManager: Pick<CustomModesManager, "updateCustomMode">
	readonly backgroundTaskRunner: Pick<BackgroundTaskRunner, "subagentParentOf">
	readonly taskCreationCallback: (task: Task) => void
	getState(): Promise<ProviderState>
	setValues(values: TumbleCodeSettings): Promise<void>
	setProviderProfile(name: string): Promise<void>
	getCurrentTask(): Task | undefined
	setCurrentTask(task: Task): Promise<void>
	leaveCurrentTask(): Promise<void>
	getHistoryItem(id: string): Promise<HistoryItem>
	getBackgroundTask(taskId: string): Task | undefined
	findLiveTask(taskId: string): Task | undefined
	getApiConfigurationForMode(mode: string): Promise<{ apiConfiguration: ProviderSettings; name: string } | undefined>
	cancelTask(): Promise<void>
	cancelSubagent(taskId: string): void
	postStateToWebview(): Promise<void>
	postMessageToWebview(message: ExtensionMessage): Promise<void>
	createTaskWithHistoryItem(
		historyItem: HistoryItem & { parentTask?: Task },
		options?: { startTask?: boolean },
	): Promise<Task>
	showTaskWithId(id: string): Promise<void>
	// Internal hooks called through the host so existing prototype-call unit tests
	// can override/mock them on stand-in objects.
	switchAwayFromCurrentTask(): Promise<void>
	reattachTask(task: Task, historyItem: HistoryItem): Promise<void>
	newTaskFromHistory(
		historyItem: HistoryItem & { parentTask?: Task },
		settings: Pick<ProviderState, "enableCheckpoints" | "checkpointTimeout"> & {
			profileOptions: ReturnType<typeof profileTaskOptions>
		},
		startTask: boolean,
	): Task
}

/**
 * Owns foreground/detached task creation, history rehydration, switching,
 * reattachment, stopping, and resuming stopped tasks.
 *
 * `cancelTask` intentionally remains on `ClineProvider`.
 */
export class TaskSessionController {
	constructor(private readonly host: TaskSessionHost) {}

	/**
	 * Leaves the current task at a task boundary (new task, clearTask, open
	 * from history, reattach). The subagent panel is reset first, while the
	 * leaving task is still current: the broadcast carries its id as
	 * `sourceTaskId`, which the webview's scope guard accepts, and drops the
	 * rows of finished fan-outs.
	 */
	async switchAwayFromCurrentTask(): Promise<void> {
		this.host.subagentRegistry.clearSettled()
		await this.host.leaveCurrentTask()
	}

	/**
	 * The Task for `historyItem`, with the options every rebuild from history
	 * shares (on screen in createTaskWithHistoryItem, off screen in
	 * createDetachedTaskFromHistory).
	 */
	newTaskFromHistory(
		historyItem: HistoryItem & { parentTask?: Task },
		settings: Pick<ProviderState, "enableCheckpoints" | "checkpointTimeout"> & {
			profileOptions: ReturnType<typeof profileTaskOptions>
		},
		startTask: boolean,
	): Task {
		const { profileOptions, enableCheckpoints, checkpointTimeout } = settings
		return new Task({
			provider: this.host as unknown as ClineProvider,
			...profileOptions,
			// A finished subagent opens read-only (see TaskResumption): no
			// checkpoint may restore its worktree's state into the workspace.
			enableCheckpoints: enableCheckpoints && !historyItem.isSubagent,
			checkpointTimeout,
			historyItem,
			parentTask: historyItem.parentTask,
			taskNumber: historyItem.number,
			workspacePath: historyItem.workspace,
			onCreated: this.host.taskCreationCallback,
			startTask,
			// Preserve the status from the history item to avoid overwriting it when the task saves messages
			initialStatus: historyItem.status,
		})
	}

	async createTask(
		text?: string,
		images?: string[],
		parentTask?: Task,
		options: CreateTaskOptions = {},
		configuration: TumbleCodeSettings = {},
	): Promise<Task> {
		await this.host.setValues(configuration)

		if (configuration.allowedCommands) {
			await vscode.workspace
				.getConfiguration(Package.name)
				.update("allowedCommands", configuration.allowedCommands, vscode.ConfigurationTarget.Global)
		}

		if (configuration.deniedCommands) {
			await vscode.workspace
				.getConfiguration(Package.name)
				.update("deniedCommands", configuration.deniedCommands, vscode.ConfigurationTarget.Global)
		}

		if (configuration.commandExecutionTimeout !== undefined) {
			await vscode.workspace
				.getConfiguration(Package.name)
				.update(
					"commandExecutionTimeout",
					configuration.commandExecutionTimeout,
					vscode.ConfigurationTarget.Global,
				)
		}

		if (configuration.currentApiConfigName) {
			await this.host.setProviderProfile(configuration.currentApiConfigName)
		}

		// Register custom modes so the CustomModesManager knows about them.
		// setValues writes to global state, but the manager overwrites that
		// when it merges .roomodes + global settings on refresh.  Persisting
		// via updateCustomMode ensures modes survive the merge cycle.
		if (configuration.customModes?.length) {
			for (const mode of configuration.customModes) {
				await this.host.customModesManager.updateCustomMode(mode.slug, mode)
			}
		}

		const { apiConfiguration, organizationAllowList, enableCheckpoints, checkpointTimeout } =
			await this.host.getState()

		// Single-open-task invariant: always enforce for user-initiated top-level tasks
		if (!parentTask) {
			// Subagents from the previous task never leak into the new task's panel.
			await this.host.switchAwayFromCurrentTask()
		}

		const task = new Task({
			provider: this.host as unknown as ClineProvider,
			...profileTaskOptions(apiConfiguration, organizationAllowList),
			enableCheckpoints,
			checkpointTimeout,
			task: text,
			images,
			// The root of a delegation chain is the parent's root, or the
			// parent itself when the parent is a top-level task. Read the id,
			// not a Task object: a Task only keeps its root as an id string,
			// so every level below the first child used to record its parent
			// as the root.
			rootTaskId: parentTask ? (parentTask.rootTaskId ?? parentTask.taskId) : undefined,
			parentTask,
			// The old array read (`length + 1`) always evaluated to 1 because
			// every production path popped the previous task first.
			taskNumber: 1,
			onCreated: this.host.taskCreationCallback,
			initialTodos: options.initialTodos,
			// Ensure this task is the current task before startTask() emits
			// its initial state update, so state.currentTaskId is available ASAP.
			startTask: false,
			...options,
		})

		await this.host.setCurrentTask(task)
		// Gate the explicit start so callers passing `startTask: false`
		// (e.g. delegateParentAndOpenChild) can persist surrounding metadata
		// before the task loop begins. Without this, the child loop starts here
		// and the later child.start() becomes a no-op (_started guard).
		if (options.startTask !== false) {
			task.start()
		}

		logger.info(
			`[createTask] ${task.parentTask ? "child" : "parent"} task ${task.taskId}.${task.instanceId} instantiated`,
		)

		return task
	}

	async createTaskWithHistoryItem(
		historyItem: HistoryItem & { parentTask?: Task },
		options?: { startTask?: boolean },
	): Promise<Task> {
		// Check if we're rehydrating the current task to avoid flicker
		const currentTask = this.host.getCurrentTask()
		const isRehydratingCurrentTask = currentTask && currentTask.taskId === historyItem.id

		if (!isRehydratingCurrentTask) {
			// The subagents of the task being opened are restored after it is
			// on the stack, via `rehydrateSubagents` below.
			await this.host.switchAwayFromCurrentTask()
			await this.host.taskSlot.waitForPendingDestroy(historyItem.id)
		}

		// Restore the saved mode and its provider profile (or the CLI's
		// per-mode settings) before the task reads its configuration.
		await this.host.modeProfiles.restoreForHistoryItem(historyItem)

		const { apiConfiguration, organizationAllowList, enableCheckpoints, checkpointTimeout } =
			await this.host.getState()

		// The profile is known only now, after the saved mode and profile were
		// restored above. A reopened task obeys the same organization allow
		// list as a new one. On rejection the current task (when rehydrating
		// it) is left in place; otherwise it was already closed above, exactly
		// as `createTask` does, and the webview is told there is no task open.
		let profileOptions: ReturnType<typeof profileTaskOptions>
		try {
			profileOptions = profileTaskOptions(apiConfiguration, organizationAllowList)
		} catch (error) {
			await this.host.postStateToWebview()
			throw error
		}

		const task = this.host.newTaskFromHistory(
			historyItem,
			{ profileOptions, enableCheckpoints, checkpointTimeout },
			options?.startTask ?? true,
		)

		if (isRehydratingCurrentTask) {
			// Replace the current task in-place to avoid UI flicker (the
			// slot's flicker-free rehydrate path aborts the old instance,
			// removes its listeners and installs the new one atomically).
			await this.host.taskSlot.replaceInPlace(task)

			logger.info(
				`[createTaskWithHistoryItem] rehydrated task ${task.taskId}.${task.instanceId} in-place (flicker-free)`,
			)
		} else {
			await this.host.setCurrentTask(task)

			logger.info(
				`[createTaskWithHistoryItem] ${task.parentTask ? "child" : "parent"} task ${task.taskId}.${task.instanceId} instantiated`,
			)
		}

		// Restore the historical parallel-subagent panel for this task. Reads
		// `parallelChildIds` + the `subagents.json` sidecar written by
		// `run_parallel_tasks`; no-op (panel stays empty) for pre-fix history
		// items or tasks that never fanned out. Done after the Task is on the
		// stack so `getCurrentTask()` matches the parent we are restoring,
		// and before the eager state push so the push carries the restored
		// rows. Best-effort: a missing/corrupt sidecar never breaks the
		// parent rehydration.
		await rehydrateSubagents(this.host as unknown as ClineProvider, historyItem)

		// Eager state push so the webview shows the new task immediately;
		// resumeTaskFromHistory pushes further updates asynchronously.
		await this.host.postStateToWebview()

		// A message edit confirmed with a checkpoint restore continues in the restored task.
		this.host.pendingEdits.replayInto(task, `task-${task.taskId}`)

		return task
	}

	/**
	 * Rebuilds a task from history off screen, not started (a parent resumed
	 * after its child completed off screen; see DelegationService.complete).
	 * It runs on its own profile and mode; the panel's mode, profile and slot
	 * stay with the task the user is looking at.
	 */
	async createDetachedTaskFromHistory(historyItem: HistoryItem): Promise<Task> {
		const { apiConfiguration, organizationAllowList, enableCheckpoints, checkpointTimeout } =
			await this.host.getState()
		const own = await this.host.modeProfiles.getApiConfigurationForTask(historyItem)
		const profileOptions = profileTaskOptions(own?.apiConfiguration ?? apiConfiguration, organizationAllowList)
		const task = this.host.newTaskFromHistory(
			historyItem,
			{ profileOptions, enableCheckpoints, checkpointTimeout },
			false,
		)
		this.host.taskSlot.detach(task)
		return task
	}

	/**
	 * Creates, not started, the delegated child of a parent that works off
	 * screen (see DelegationService.delegate). The child works off screen too,
	 * in `mode` on the profile pinned to it, else on its parent's profile; the
	 * panel's mode, profile and slot stay with the task the user is looking at.
	 */
	async createDetachedChildTask(
		text: string,
		parentTask: Task,
		mode: string,
		options: CreateTaskOptions,
	): Promise<Task> {
		const { organizationAllowList, enableCheckpoints, checkpointTimeout } = await this.host.getState()
		const modeProfile = await this.host.getApiConfigurationForMode(mode)
		const task = new Task({
			provider: this.host as unknown as ClineProvider,
			...profileTaskOptions(modeProfile?.apiConfiguration ?? parentTask.apiConfiguration, organizationAllowList),
			enableCheckpoints,
			checkpointTimeout,
			task: text,
			taskMode: mode,
			rootTaskId: parentTask.rootTaskId ?? parentTask.taskId,
			parentTask,
			taskNumber: 1,
			onCreated: this.host.taskCreationCallback,
			...options,
			startTask: false,
		})
		task.setTaskApiConfigName(modeProfile?.name ?? parentTask.taskApiConfigName)
		this.host.taskSlot.detach(task)
		return task
	}

	async showTaskWithId(id: string): Promise<void> {
		if (id !== this.host.getCurrentTask()?.taskId) {
			// Another panel (the sidebar or another editor tab) runs this task:
			// rebuilding it here would start a second Task with the same id,
			// both writing the same task files. Show it in that panel instead.
			const host = this.host.findLiveTask(id) ? undefined : panelRegistry.findTaskHost(id)
			if (host) {
				await host.showTaskWithId(id)
				await host.revealView()
				return
			}

			// A parallel subagent still running is a headless background task:
			// rebuilding it from history would start a second Task with the
			// same id. Its parent's subagents panel shows it live instead.
			if (this.host.getBackgroundTask(id)) {
				const parentTaskId =
					this.host.backgroundTaskRunner.subagentParentOf(id) ??
					(await this.host.getHistoryItem(id).catch(() => undefined))?.parentTaskId
				if (parentTaskId && parentTaskId !== id) {
					return this.host.showTaskWithId(parentTaskId)
				}
				await this.host.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
				return
			}

			const historyItem = await this.host.getHistoryItem(id)

			await this.host.taskSlot.waitForPendingDestroy(id)

			// A task the user left while it was working is still running:
			// put that instance back on screen instead of rebuilding it.
			const liveTask = this.host.taskSlot.findLiveInstance(id)
			if (liveTask) {
				await this.host.reattachTask(liveTask, historyItem)
				await this.host.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
				return
			}

			// Resolve the parentTask reference from the current task so that
			// subtask delegation metadata survives history-item round-trips
			// (only the IDs are persisted, not the live Task objects). With the
			// single-task slot, the previous find() over the stack could only
			// ever match the current task anyway. The root id needs no live
			// object: the Task takes it from the history item.
			let parentTask: Task | undefined
			const current = this.host.getCurrentTask()
			if (historyItem.parentTaskId && current?.taskId === historyItem.parentTaskId) {
				parentTask = current
			}

			// A parent whose child still works off screen is shown, not
			// resumed: resuming it would run it next to its own child. The
			// child's completion brings it back (DelegationService.complete).
			const awaitsLiveChild =
				!!historyItem.awaitingChildId && !!this.host.taskSlot.findLiveInstance(historyItem.awaitingChildId)
			const task = await this.host.createTaskWithHistoryItem(
				{ ...historyItem, parentTask },
				{ startTask: !awaitsLiveChild },
			)
			if (awaitsLiveChild) {
				await task.overwriteClineMessages(await task.history.getSavedClineMessages())
			}
		}

		await this.host.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
	}

	/**
	 * Puts a detached, still running task back on screen: the same steps as
	 * opening a task from history (leave the current task, restore the
	 * task's mode and profile, its subagent panel, push the state), with the
	 * live instance instead of a new one.
	 */
	async reattachTask(task: Task, historyItem: HistoryItem): Promise<void> {
		await this.host.switchAwayFromCurrentTask()
		// Install first: the profile restore below then updates this task,
		// which already runs on that profile.
		await this.host.setCurrentTask(task)
		await this.host.modeProfiles.restoreForHistoryItem(historyItem)
		await rehydrateSubagents(this.host as unknown as ClineProvider, historyItem)
		await this.host.postStateToWebview()
		logger.info(`[reattachTask] task ${task.taskId}.${task.instanceId} is back on screen`)
	}

	/**
	 * Stops one live task of this panel, whichever kind it is, the way the
	 * panel's own Stop does for that kind; false when the panel has no live
	 * task by that id. A parent stopped as "user_cancelled" also cancels the
	 * parallel subagents it waits on (RunParallelTasksTool).
	 */
	async stopTask(taskId: string): Promise<boolean> {
		if (this.host.getCurrentTask()?.taskId === taskId) {
			await this.host.cancelTask()
			return true
		}
		if (this.host.getBackgroundTask(taskId)) {
			this.host.cancelSubagent(taskId)
			return true
		}
		const detached = this.host.taskSlot.findLiveInstance(taskId)
		if (!detached) {
			return false
		}
		// A detached task leaves the detached set on its own TaskAborted.
		logger.info(`[stopTask] cancelling detached task ${detached.taskId}.${detached.instanceId}`)
		detached.abortReason = "user_cancelled"
		detached.cancelCurrentRequest(true)
		await detached.abortTask().catch((error) => logger.debug(`[stopTask] abortTask failed: ${String(error)}`))
		return true
	}

	/**
	 * Resumes a stopped task the way its Resume Task button does: shows it
	 * (rebuilt from history when nothing runs it) and answers the resume_task
	 * ask the rebuilt task waits on. Showing alone resumes nothing, and a task
	 * just stopped is already on screen, so showing it is a no-op. With
	 * `message` it answers as typing into the opened task does, which also
	 * continues a finished task (resume_completed_task). False when the task
	 * does not reach such an ask in time (it runs, or it finished).
	 */
	async resumeStoppedTask(
		taskId: string,
		message?: { text: string; images?: string[] },
		timeoutMs = 10_000,
	): Promise<boolean> {
		await this.host.showTaskWithId(taskId)
		const asks: ClineAsk[] = message ? ["resume_task", "resume_completed_task"] : ["resume_task"]
		const waitingTask = () => {
			const task = this.host.findLiveTask(taskId)
			const last = task?.clineMessages.at(-1)
			return last?.type === "ask" && asks.includes(last.ask!) && !last.partial && !last.isAnswered
				? task
				: undefined
		}
		try {
			await pWaitFor(() => waitingTask() !== undefined, { timeout: timeoutMs, interval: 100 })
		} catch {
			return false
		}
		if (message) {
			waitingTask()?.handleWebviewAskResponse("messageResponse", message.text, message.images)
		} else {
			waitingTask()?.handleWebviewAskResponse("yesButtonClicked")
		}
		return true
	}
}
