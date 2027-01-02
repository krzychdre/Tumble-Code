// npx vitest run core/task/__tests__/TaskMessageLog.background-guard.spec.ts

import { describe, it, expect, beforeEach, vi } from "vitest"

vi.mock("../../task-persistence", () => ({
	saveTaskMessages: vi.fn().mockResolvedValue(undefined),
	readTaskMessages: vi.fn().mockResolvedValue([]),
	saveApiMessages: vi.fn().mockResolvedValue(undefined),
	readApiMessages: vi.fn().mockResolvedValue([]),
	taskMetadata: vi.fn().mockResolvedValue({
		historyItem: { id: "bg-task-1", ts: Date.now(), task: "test", messages: [] },
		tokenUsage: {},
	}),
}))

import { TaskMessageLog, type TaskMessageLogAccess } from "../TaskMessageLog"
import * as taskPersistence from "../../task-persistence"

const saveTaskMessages = vi.mocked(taskPersistence.saveTaskMessages)
const readTaskMessages = vi.mocked(taskPersistence.readTaskMessages)
const taskMetadata = vi.mocked(taskPersistence.taskMetadata)

function buildAccess(overrides: Partial<TaskMessageLogAccess> = {}): TaskMessageLogAccess {
	const provider = {
		updateTaskHistory: vi.fn().mockResolvedValue(undefined),
	}
	return {
		taskId: "bg-task-1",
		globalStoragePath: "/tmp/storage",
		apiConversationHistory: [],
		clineMessages: [{ type: "say", say: "text", text: "hello", ts: 1 }],
		api: {} as any,
		apiConfiguration: {} as any,
		userMessageContent: [],
		assistantMessageSavedToHistory: true,
		abort: false,
		providerRef: { deref: () => provider } as unknown as TaskMessageLogAccess["providerRef"],
		cloudSyncedMessageTimestamps: new Set<number>(),
		rootTaskId: undefined,
		parentTaskId: undefined,
		taskNumber: 1,
		cwd: "/tmp",
		_taskMode: "code",
		_taskApiConfigName: "test",
		taskApiConfigReady: Promise.resolve(),
		initialStatus: undefined,
		toolUsage: {},
		debouncedEmitTokenUsage: vi.fn(),
		emit: vi.fn(),
		restoreTodoListForTask: vi.fn(),
		isBackground: false,
		...overrides,
	} as unknown as TaskMessageLogAccess
}

describe("TaskMessageLog.saveClineMessages — background guard", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		readTaskMessages.mockResolvedValue([])
	})

	it("calls updateTaskHistory for foreground tasks", async () => {
		const access = buildAccess({ isBackground: false })
		const history = new TaskMessageLog(access)

		await history.saveClineMessages()

		expect(saveTaskMessages).toHaveBeenCalled()
		expect(taskMetadata).toHaveBeenCalled()
		expect(access.providerRef.deref()?.updateTaskHistory).toHaveBeenCalled()
	})

	it("saves messages but skips updateTaskHistory for background tasks", async () => {
		const access = buildAccess({ isBackground: true })
		const history = new TaskMessageLog(access)

		await history.saveClineMessages()

		expect(saveTaskMessages).toHaveBeenCalled()
		expect(taskMetadata).toHaveBeenCalled()
		expect(access.providerRef.deref()?.updateTaskHistory).not.toHaveBeenCalled()
		expect(taskMetadata).toHaveBeenCalledWith(expect.objectContaining({ isSubagent: false, workspace: "/tmp" }))
	})

	// A parallel subagent has no runtime parent; its history lineage places the
	// item under the fan-out parent, in the parent's workspace, not its worktree.
	it("writes a parallel subagent's history item as a subtask of the fan-out parent", async () => {
		const access = buildAccess({
			isBackground: true,
			cwd: "/worktrees/child",
			historyLineage: { parentTaskId: "parent-1", rootTaskId: "root-1", workspace: "/project" },
		})
		const history = new TaskMessageLog(access)

		await history.saveClineMessages()

		expect(taskMetadata).toHaveBeenCalledWith(
			expect.objectContaining({
				parentTaskId: "parent-1",
				rootTaskId: "root-1",
				workspace: "/project",
				taskNumber: 1,
				isSubagent: true,
			}),
		)
		expect(access.providerRef.deref()?.updateTaskHistory).toHaveBeenCalled()
	})
})

describe("TaskMessageLog — serialization, overwrite, and timer unref", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		readTaskMessages.mockResolvedValue([])
	})

	it("serializes concurrent saveApiConversationHistory calls so older snapshots cannot overwrite newer ones", async () => {
		const written: number[] = []
		let releaseFirst!: () => void
		vi.mocked(taskPersistence.saveApiMessages).mockImplementation(async ({ messages }) => {
			if (written.length === 0) {
				await new Promise<void>((resolve) => {
					releaseFirst = resolve
				})
			}
			written.push(messages.length)
		})

		const access = buildAccess({
			apiConversationHistory: [{ role: "user", content: "first" }] as any,
		})
		const history = new TaskMessageLog(access)

		const firstSave = history.saveApiConversationHistory()
		await vi.waitFor(() => expect(releaseFirst).toBeDefined())
		access.apiConversationHistory.push({ role: "assistant", content: "second" } as any)
		const secondSave = history.saveApiConversationHistory()

		releaseFirst()
		await Promise.all([firstSave, secondSave])

		expect(written).toEqual([1, 2])
	})

	it("overwriteClineMessages flushes immediately and skips webview push for off-screen or background tasks", async () => {
		const postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined)
		const provider = {
			updateTaskHistory: vi.fn().mockResolvedValue(undefined),
			postStateToWebviewWithoutTaskHistory,
			getCurrentTask: () => ({ taskId: "other-task" }),
		}
		const access = buildAccess({
			isBackground: false,
			providerRef: { deref: () => provider } as unknown as TaskMessageLogAccess["providerRef"],
		})
		const history = new TaskMessageLog(access)

		// First write creates history item.
		await history.saveClineMessages()
		saveTaskMessages.mockClear()

		// Off-screen overwrite must still flush synchronously and skip state push.
		await history.overwriteClineMessages([{ type: "say", say: "text", text: "replaced", ts: 2 }])

		expect(postStateToWebviewWithoutTaskHistory).not.toHaveBeenCalled()
		expect(saveTaskMessages).toHaveBeenCalledTimes(1)
	})

	it("scheduleClineMessagesSave unrefs pending idle and maxWait timers", async () => {
		const unref = vi.fn()
		const originalSetTimeout = globalThis.setTimeout
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: any, ms?: number) => {
			const handle = originalSetTimeout(fn, ms)
			handle.unref = unref as any
			return handle
		})
		try {
			const access = buildAccess()
			const history = new TaskMessageLog(access)
			await history.saveClineMessages() // initial write sets hasWrittenClineMessages = true

			await history.saveClineMessages() // schedules coalesced save
			expect(unref).toHaveBeenCalledTimes(2)
			await history.flushClineMessages()
		} finally {
			setTimeoutSpy.mockRestore()
		}
	})
})
