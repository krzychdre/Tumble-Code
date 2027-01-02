// npx vitest run core/task/__tests__/TaskMessageLog.background-guard.spec.ts

import { describe, it, expect, beforeEach, vi } from "vitest"

const { mockWriteFileAtomic, mockSafeWriteJson, mockMkdir } = vi.hoisted(() => ({
	mockWriteFileAtomic: vi.fn().mockResolvedValue(undefined),
	mockSafeWriteJson: vi.fn().mockResolvedValue(undefined),
	mockMkdir: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@tumble-code/core/fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tumble-code/core/fs")>()
	return {
		...actual,
		writeFileAtomic: mockWriteFileAtomic,
		safeWriteJson: mockSafeWriteJson,
	}
})

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	return {
		...actual,
		mkdir: mockMkdir,
	}
})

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

		expect(mockWriteFileAtomic).toHaveBeenCalled()
		expect(taskMetadata).toHaveBeenCalled()
		expect(access.providerRef.deref()?.updateTaskHistory).toHaveBeenCalled()
	})

	it("saves messages but skips updateTaskHistory for background tasks", async () => {
		const access = buildAccess({ isBackground: true })
		const history = new TaskMessageLog(access)

		await history.saveClineMessages()

		expect(mockWriteFileAtomic).toHaveBeenCalled()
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
		mockWriteFileAtomic.mockImplementation(async (_filePath: string, data: string) => {
			if (written.length === 0) {
				await new Promise<void>((resolve) => {
					releaseFirst = resolve
				})
			}
			written.push(JSON.parse(data).length)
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

	it("writes via native JSON.stringify + writeFileAtomic without calling structuredClone, falling back to safeWriteJson on RangeError", async () => {
		const cloneSpy = vi.spyOn(globalThis, "structuredClone")
		const access = buildAccess({
			apiConversationHistory: [{ role: "user", content: "fast path" }] as any,
		})
		const history = new TaskMessageLog(access)

		expect(await history.saveApiConversationHistory()).toBe(true)
		expect(cloneSpy).not.toHaveBeenCalled()
		expect(mockWriteFileAtomic).toHaveBeenCalledTimes(1)
		expect(mockWriteFileAtomic).toHaveBeenCalledWith(
			expect.stringContaining("api_conversation_history.json"),
			JSON.stringify(access.apiConversationHistory),
		)
		expect(mockSafeWriteJson).not.toHaveBeenCalled()

		const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => {
			throw new RangeError("Invalid string length")
		})
		expect(await history.saveApiConversationHistory()).toBe(true)
		expect(mockSafeWriteJson).toHaveBeenCalledTimes(1)
		expect(mockSafeWriteJson).toHaveBeenCalledWith(
			expect.stringContaining("api_conversation_history.json"),
			access.apiConversationHistory,
		)
		stringifySpy.mockRestore()
		cloneSpy.mockRestore()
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
		mockWriteFileAtomic.mockClear()

		// Off-screen overwrite must still flush synchronously and skip state push.
		await history.overwriteClineMessages([{ type: "say", say: "text", text: "replaced", ts: 2 }])

		expect(postStateToWebviewWithoutTaskHistory).not.toHaveBeenCalled()
		expect(mockWriteFileAtomic).toHaveBeenCalledTimes(1)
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
