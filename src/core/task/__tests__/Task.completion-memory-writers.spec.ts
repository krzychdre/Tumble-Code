// npx vitest run core/task/__tests__/Task.completion-memory-writers.spec.ts

// The memory background writers (extraction + dream) must run when a
// top-level task finishes normally. `Task` hooks them on `TaskCompleted`, but
// `AttemptCompletionTool` emits `TaskCompleted` only when the
// `completion_result` ask is answered with `yesButtonClicked`. The VS Code
// webview never sends that answer: its "Start New Task" button (and every
// other way of leaving a finished task) goes through `clearTask` ->
// `clearCurrentTask` -> `abortTask(true)`, an ABANDONED abort, and
// abandoned aborts skip the writers. So in the VS Code chat the writers
// never ran after a normally completed task.
//
// These tests drive the real pieces: a real `Task` (with its real
// `TaskLifecycle` and `TaskAskSay`), the real `AttemptCompletionTool`, and
// the real `ClineProvider.clearTask` / `clearCurrentTask` bodies bound to
// a minimal provider stand-in. Only the memory writer entry points are spied.

import { TumbleCodeEventName, type ProviderSettings } from "@tumble-code/types"

const { extractSpy, dreamSpy, drainExtractionSpy, drainDreamsSpy, captureTaskCompletedSpy } = vi.hoisted(() => ({
	captureTaskCompletedSpy: vi.fn(),
	extractSpy: vi.fn().mockResolvedValue(undefined),
	dreamSpy: vi.fn().mockResolvedValue(undefined),
	drainExtractionSpy: vi.fn().mockResolvedValue(undefined),
	drainDreamsSpy: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../memory", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../memory")>()),
	executeExtractMemories: extractSpy,
	drainPendingExtraction: drainExtractionSpy,
	drainPendingDreams: drainDreamsSpy,
	renderTranscript: vi.fn().mockReturnValue(""),
	isAutoMemoryEnabled: vi.fn().mockReturnValue(true),
}))

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		hasInstance: () => true,
		// Every capture method is a no-op, except that a "Task Completed" event
		// (TelemetryEventName.TASK_COMPLETED) is forwarded to the completion
		// counter the telemetry tests below assert on, as (taskId, properties).
		instance: new Proxy(
			{},
			{
				get: (_target, name) =>
					name === "capture"
						? (event: string, properties?: { taskId?: string }) => {
								if (event === "Task Completed") {
									captureTaskCompletedSpy(properties?.taskId, properties)
								}
							}
						: vi.fn(),
			},
		),
	},
}))

vi.mock("../../../integrations/terminal/TerminalRegistry", () => ({
	TerminalRegistry: { releaseTerminalsForTask: vi.fn() },
}))
vi.mock("../../ignore/RooIgnoreController", { spy: true })
vi.mock("../../protect/RooProtectedController")
vi.mock("../../context-tracking/FileContextTracker")
vi.mock("../../../integrations/editor/DiffViewProvider")
vi.mock("../../tools/ToolRepetitionDetector")
vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn(() => ({
		getModel: () => ({ info: {}, id: "test-model" }),
	})),
}))

import { Task, type TaskOptions } from "../Task"
import { RooIgnoreController } from "../../ignore/RooIgnoreController"
import { ClineProvider } from "../../webview/ClineProvider"
import { TaskSlot } from "../../webview/TaskSlot"
import { SubagentRegistry } from "../../webview/SubagentRegistry"
import { attemptCompletionTool, type AttemptCompletionCallbacks } from "../../tools/AttemptCompletionTool"

type ProviderStandIn = {
	taskSlot: TaskSlot
	taskEventListeners: Map<Task, Array<() => void>>
	// The real clearCurrentTask reports the empty slot to the task-history
	// gateway (P7); the stand-in stubs that seam.
	taskHistory: { setLiveTaskId: (id: string | undefined) => void }
	subagentRegistry: SubagentRegistry
	clearCurrentTask: typeof ClineProvider.prototype.clearCurrentTask
	leaveCurrentTask: typeof ClineProvider.prototype.leaveCurrentTask
	clearTask: typeof ClineProvider.prototype.clearTask
	switchAwayFromCurrentTask: () => Promise<void>
	cancelTask: typeof ClineProvider.prototype.cancelTask
	delegation: { detach: (parentTaskId: string, childTaskId: string) => Promise<boolean> }
	context: { globalStorageUri: { fsPath: string } }
	getState: () => Promise<{ mode?: unknown }>
	getValue: (key: string) => unknown
	getHistoryItem: (id: string) => Promise<{ status?: string }>
	postStateToWebview: () => Promise<void>
	postMessageToWebview: (message: unknown) => Promise<void>
	updateTaskHistory: (item: unknown) => Promise<unknown>
	backgroundTaskRunner: {
		notifyBackgroundOutcome: (message: string) => void
		memoryWriterQuery: (foreground: unknown, taskId?: string) => () => Promise<string>
		startAutoDream: typeof dreamSpy
	}
}

function makeProvider(): ProviderStandIn {
	// The fields `Task`, `TaskAskSay` and `TaskLifecycle` read from their
	// provider, plus the real `clearTask` / `clearCurrentTask` bodies so
	// the test walks the exact code the webview's "Start New Task" reaches.
	const provider: ProviderStandIn = {
		taskSlot: undefined as unknown as TaskSlot,
		taskEventListeners: new Map(),
		taskHistory: { setLiveTaskId: vi.fn() },
		subagentRegistry: new SubagentRegistry(() => {}),
		clearCurrentTask: ClineProvider.prototype.clearCurrentTask,
		leaveCurrentTask: ClineProvider.prototype.leaveCurrentTask,
		clearTask: ClineProvider.prototype.clearTask,
		switchAwayFromCurrentTask: (ClineProvider.prototype as any).switchAwayFromCurrentTask,
		cancelTask: ClineProvider.prototype.cancelTask,
		delegation: {
			detach: vi.fn().mockResolvedValue(false) as unknown as (
				parentTaskId: string,
				childTaskId: string,
			) => Promise<boolean>,
		},
		context: { globalStorageUri: { fsPath: "/test/storage" } },
		getState: vi.fn().mockResolvedValue({ mode: "code" }),
		getValue: vi.fn().mockReturnValue(undefined),
		getHistoryItem: vi.fn().mockResolvedValue({ status: "completed" }),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		updateTaskHistory: vi.fn().mockResolvedValue([]),
		backgroundTaskRunner: {
			notifyBackgroundOutcome: vi.fn(),
			memoryWriterQuery: vi.fn(() => async () => "NONE"),
			startAutoDream: dreamSpy,
		},
		getCurrentTask(this: ProviderStandIn) {
			return this.taskSlot.current
		},
	} as ProviderStandIn
	provider.taskSlot = new TaskSlot({
		getState: () => provider.getState(),
		performPreparationTasks: vi.fn().mockResolvedValue(undefined),
		removeTaskEventListeners: (task) => {
			const cleanups = provider.taskEventListeners.get(task)
			if (cleanups) {
				cleanups.forEach((cleanup: () => void) => cleanup())
				provider.taskEventListeners.delete(task)
			}
		},
		detachDelegatedParent: (parentTaskId, childTaskId) => provider.delegation.detach(parentTaskId, childTaskId),
		onDetachedTaskCompleted: vi.fn(),
	})
	return provider
}

function makeTask(
	provider: ProviderStandIn,
	options: Pick<TaskOptions, "isBackground" | "historyLineage" | "workspacePath"> & { parentTaskId?: string } = {},
): Task {
	const task = new Task({
		provider: provider as unknown as ClineProvider,
		apiConfiguration: { apiProvider: "anthropic", apiKey: "test-key" } as ProviderSettings,
		startTask: false,
		isBackground: options.isBackground,
		historyLineage: options.historyLineage,
		workspacePath: options.workspacePath,
	})
	if (options.parentTaskId) {
		;(task as unknown as { parentTaskId: string }).parentTaskId = options.parentTaskId
	}
	// Keep the message bookkeeping in memory (no disk writes in a unit test).
	const history = (task as unknown as { history: Record<string, unknown> }).history
	history.addToClineMessages = async (message: unknown) => {
		task.clineMessages.push(message as (typeof task.clineMessages)[number])
	}
	history.saveClineMessages = vi.fn().mockResolvedValue(undefined)
	history.updateClineMessage = vi.fn().mockResolvedValue(undefined)
	;(task as unknown as { checkpointSave: unknown }).checkpointSave = vi.fn().mockResolvedValue(undefined)
	provider.taskSlot.seedForTests(task)
	return task
}

function callbacks(): AttemptCompletionCallbacks {
	return {
		askApproval: vi.fn(),
		handleError: vi.fn(),
		pushToolResult: vi.fn(),
		askFinishSubTaskApproval: vi.fn().mockResolvedValue(true),
		toolDescription: vi.fn().mockReturnValue("attempt_completion"),
	}
}

/**
 * Run attempt_completion until it blocks on the completion_result ask. The
 * still-pending tool run is returned inside an object (an async function
 * returning a bare promise would adopt it and wait for the answer).
 */
async function completeAndWaitForAsk(task: Task, cb = callbacks()): Promise<{ run: Promise<void> }> {
	const run = attemptCompletionTool.execute({ result: "All done." }, task, cb)
	await vi.waitFor(() => {
		const last = task.clineMessages.at(-1)
		expect(last?.type).toBe("ask")
		expect(last?.ask).toBe("completion_result")
	})
	return { run }
}

describe("memory writers after a normally completed task", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		// Reset implementations too: one test swaps in never-settling drains.
		drainExtractionSpy.mockReset().mockResolvedValue(undefined)
		drainDreamsSpy.mockReset().mockResolvedValue(undefined)
	})

	it("runs the writers once when the webview clears a finished task (Start New Task)", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)

		await completeAndWaitForAsk(task)
		expect(extractSpy).not.toHaveBeenCalled()

		// ChatView answers completion_result with startNewTask() -> "clearTask".
		await provider.clearTask()

		expect(provider.taskSlot.current).toBeUndefined()
		expect(task.abandoned).toBe(true)
		expect(extractSpy).toHaveBeenCalledTimes(1)
		expect(extractSpy.mock.calls[0][0]).toMatchObject({ taskId: task.taskId, isMainAgent: true })
		await vi.waitFor(() => expect(dreamSpy).toHaveBeenCalledTimes(1))
	})

	it("does not block the clear on draining the writers it just started", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		await completeAndWaitForAsk(task)

		// A drain that never settles would freeze "Start New Task" (the
		// message handler awaits clearTask before posting the new state).
		drainExtractionSpy.mockImplementation(() => new Promise(() => {}))
		drainDreamsSpy.mockImplementation(() => new Promise(() => {}))

		const cleared = await Promise.race([
			provider.clearTask().then(() => "cleared"),
			new Promise((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
		])

		expect(cleared).toBe("cleared")
		expect(extractSpy).toHaveBeenCalledTimes(1)
	})

	it("runs the writers once when the user switches to another task from history", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		await completeAndWaitForAsk(task)

		// createTaskWithHistoryItem / createTask pop the finished task the
		// same way: clearCurrentTask -> abortTask(true).
		await provider.clearCurrentTask()

		expect(extractSpy).toHaveBeenCalledTimes(1)
	})

	it("runs the writers exactly once when the ask is accepted with yes and the task is cleared afterwards", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		const completed = vi.fn()
		task.on(TumbleCodeEventName.TaskCompleted, completed)

		const { run } = await completeAndWaitForAsk(task)
		task.handleWebviewAskResponse("yesButtonClicked")
		await run

		expect(completed).toHaveBeenCalledTimes(1)
		expect(extractSpy).toHaveBeenCalledTimes(1)

		await provider.clearTask()

		expect(extractSpy).toHaveBeenCalledTimes(1)
	})

	it("does not run the writers when the user answers the completion with feedback and it is then cleared mid-run", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		const cb = callbacks()

		const { run } = await completeAndWaitForAsk(task, cb)
		task.handleWebviewAskResponse("messageResponse", "please also add tests")
		await run
		expect(cb.pushToolResult).toHaveBeenCalledTimes(1)

		// The loop continues with the feedback; leaving now is abandoning a
		// task that is no longer at a completion boundary.
		await provider.clearTask()

		expect(extractSpy).not.toHaveBeenCalled()
		expect(dreamSpy).not.toHaveBeenCalled()
	})

	it("does not run the writers on Stop (user cancel) while the completion ask is pending", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		await completeAndWaitForAsk(task)

		// ClineProvider.cancelTask marks the abort as a user cancel first.
		task.abortReason = "user_cancelled"
		await task.abortTask()
		// Rehydration afterwards pops the same instance as an abandoned abort.
		await provider.clearCurrentTask()

		expect(extractSpy).not.toHaveBeenCalled()
		expect(dreamSpy).not.toHaveBeenCalled()
	})

	it("does not run the writers for a background task left at a completion ask", async () => {
		const provider = makeProvider()
		const task = makeTask(provider, { isBackground: true })
		await completeAndWaitForAsk(task)

		await provider.clearTask()

		expect(extractSpy).not.toHaveBeenCalled()
		expect(dreamSpy).not.toHaveBeenCalled()
	})

	it("does not run the writers when a task reopened from history is cleared", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		// A completed task reopened from history carries the old
		// completion_result ask from an earlier session; this instance never
		// asked it, so clearing must not re-extract the whole old conversation.
		task.clineMessages.push({ ts: 1, type: "ask", ask: "completion_result", text: "" })

		await provider.clearTask()

		expect(extractSpy).not.toHaveBeenCalled()
	})
})

// The same accepted end of a task must also be counted as a completed task in
// telemetry. The TASK_COMPLETED capture is only called next to
// the `TaskCompleted` emit in `AttemptCompletionTool` (the "yes" answer and
// delegation), so a top-level chat completion that the user leaves with
// "Start New Task" (VS Code) or /new and /clear (CLI) was never counted. The
// public `TaskCompleted` event must stay as it was: API consumers and
// `BackgroundTaskRunner.awaitTaskCompletion` see `TaskAborted` for this abort.
describe("task-completed telemetry after a normally completed task", () => {
	function trackEvents(task: Task) {
		const completed = vi.fn()
		const aborted = vi.fn()
		task.on(TumbleCodeEventName.TaskCompleted, completed)
		task.on(TumbleCodeEventName.TaskAborted, aborted)
		return { completed, aborted }
	}

	beforeEach(() => {
		vi.clearAllMocks()
		drainExtractionSpy.mockReset().mockResolvedValue(undefined)
		drainDreamsSpy.mockReset().mockResolvedValue(undefined)
	})

	it("counts the task once when the webview clears a finished task, without emitting TaskCompleted", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		const events = trackEvents(task)

		await completeAndWaitForAsk(task)
		expect(captureTaskCompletedSpy).not.toHaveBeenCalled()

		await provider.clearTask()

		expect(captureTaskCompletedSpy).toHaveBeenCalledTimes(1)
		// The task is already popped when the abort runs, so the provider's
		// ambient "current task" properties describe no task (or the parent
		// below it). The task-scoped ones must come from the task itself.
		expect(captureTaskCompletedSpy).toHaveBeenCalledWith(
			task.taskId,
			expect.objectContaining({ modelId: "test-model", isSubtask: false, parentTaskId: undefined }),
		)
		expect(events.completed).not.toHaveBeenCalled()
		expect(events.aborted).toHaveBeenCalledTimes(1)
	})

	it("attributes a subtask that ends at its own completion ask to itself, not to the parent below it", async () => {
		const provider = makeProvider()
		makeTask(provider)
		// History says the parent no longer awaits this child ("completed"),
		// so attempt_completion falls through to the normal completion ask.
		const child = makeTask(provider, { parentTaskId: "parent-task" })
		await completeAndWaitForAsk(child)

		await provider.clearCurrentTask()

		expect(captureTaskCompletedSpy).toHaveBeenCalledTimes(1)
		expect(captureTaskCompletedSpy).toHaveBeenCalledWith(
			child.taskId,
			expect.objectContaining({ isSubtask: true, parentTaskId: "parent-task" }),
		)
	})

	it("counts the task once when the user switches to another task from history", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		await completeAndWaitForAsk(task)

		await provider.clearCurrentTask()

		expect(captureTaskCompletedSpy).toHaveBeenCalledTimes(1)
		expect(captureTaskCompletedSpy).toHaveBeenCalledWith(task.taskId, expect.anything())
	})

	it("counts the task once, not twice, when the ask is accepted with yes and the task is cleared afterwards", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		const events = trackEvents(task)

		const { run } = await completeAndWaitForAsk(task)
		task.handleWebviewAskResponse("yesButtonClicked")
		await run

		expect(captureTaskCompletedSpy).toHaveBeenCalledTimes(1)
		expect(events.completed).toHaveBeenCalledTimes(1)

		await provider.clearTask()

		expect(captureTaskCompletedSpy).toHaveBeenCalledTimes(1)
		expect(events.completed).toHaveBeenCalledTimes(1)
	})

	it("does not count the task when the completion is answered with feedback and then cleared mid-run", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)

		const { run } = await completeAndWaitForAsk(task)
		task.handleWebviewAskResponse("messageResponse", "please also add tests")
		await run
		await provider.clearTask()

		expect(captureTaskCompletedSpy).not.toHaveBeenCalled()
	})

	it("does not count the task on Stop (user cancel) while the completion ask is pending", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		await completeAndWaitForAsk(task)

		task.abortReason = "user_cancelled"
		await task.abortTask()
		await provider.clearCurrentTask()

		expect(captureTaskCompletedSpy).not.toHaveBeenCalled()
	})

	it("does not count a background task left at a completion ask", async () => {
		const provider = makeProvider()
		const task = makeTask(provider, { isBackground: true })
		await completeAndWaitForAsk(task)

		await provider.clearTask()

		expect(captureTaskCompletedSpy).not.toHaveBeenCalled()
	})

	it("does not count a task reopened from history when it is cleared", async () => {
		const provider = makeProvider()
		const task = makeTask(provider)
		task.clineMessages.push({ ts: 1, type: "ask", ask: "completion_result", text: "" })

		await provider.clearTask()

		expect(captureTaskCompletedSpy).not.toHaveBeenCalled()
	})
})

// A parallel subagent's lineage is for its history item only: a runtime
// parentTaskId would route attempt_completion into new_task delegation, and a
// parentTask would make it run in the parent's workspace instead of its worktree.
describe("parallel subagent history lineage", () => {
	it("keeps the live task without a parent and in its own workspace", async () => {
		const provider = makeProvider()
		const task = makeTask(provider, {
			isBackground: true,
			workspacePath: "/worktrees/child",
			historyLineage: { parentTaskId: "parent-1", rootTaskId: "root-1", workspace: "/project" },
		})

		expect(task.parentTaskId).toBeUndefined()
		expect(task.rootTaskId).toBeUndefined()
		expect(task.workspacePath).toBe("/worktrees/child")
		expect(task.historyLineage).toEqual({ parentTaskId: "parent-1", rootTaskId: "root-1", workspace: "/project" })
		// The parent's .rooignore applies to the subagent.
		expect(RooIgnoreController).toHaveBeenLastCalledWith("/worktrees/child", "/project")
	})
})
