const showErrorMessage = vi.hoisted(() => vi.fn())

vi.mock("vscode", () => ({
	window: { showErrorMessage },
}))
vi.mock("../../../../i18n", () => ({ t: (key: string) => key }))
vi.mock("../../../../utils/logging", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import type { HandlerContext } from "../context"
import { taskLifecycleHandlers } from "../taskLifecycle"

function makeContext(overrides: Record<string, unknown> = {}) {
	const postMessageToWebview = vi.fn().mockResolvedValue(undefined)
	const postStateToWebview = vi.fn().mockResolvedValue(undefined)
	const provider = {
		postMessageToWebview,
		postStateToWebview,
		getState: vi.fn().mockResolvedValue({}),
		createTask: vi.fn().mockRejectedValue(new Error("boom create")),
		showTaskWithId: vi.fn().mockRejectedValue(new Error("missing task")),
		deleteTaskWithId: vi.fn().mockResolvedValue(undefined),
		exportTaskWithId: vi.fn().mockResolvedValue(undefined),
		getCurrentTask: vi.fn().mockReturnValue({ taskId: "current-1" }),
		...overrides,
	}
	return {
		ctx: { provider, getCurrentCwd: () => "/tmp" } as unknown as HandlerContext,
		provider,
		postMessageToWebview,
		postStateToWebview,
	}
}

describe("taskLifecycle handlers", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("emits taskStartError when newTask fails", async () => {
		const { ctx, postMessageToWebview } = makeContext({ getCurrentTask: vi.fn().mockReturnValue(undefined) })

		await taskLifecycleHandlers.newTask!(ctx, { type: "newTask", text: "hi", taskId: "bad-task" })

		expect(postMessageToWebview).toHaveBeenCalledWith({ type: "invoke", invoke: "newChat" })
		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "taskStartError",
			text: "bad-task",
			error: "boom create",
		})
		expect(showErrorMessage).toHaveBeenCalledWith("Failed to create task: boom create")
	})

	it("emits taskStartError when showTaskWithId fails", async () => {
		const { ctx, postMessageToWebview } = makeContext()

		await taskLifecycleHandlers.showTaskWithId!(ctx, { type: "showTaskWithId", text: "t-404" })

		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "taskStartError",
			text: "t-404",
			error: "missing task",
		})
		expect(showErrorMessage).toHaveBeenCalledWith("common:errors.task_show_failed: missing task")
	})

	it("suppresses per-task state pushes during deleteMultipleTasksWithIds", async () => {
		const { ctx, provider, postStateToWebview } = makeContext()
		const ids = Array.from({ length: 20 }, (_, i) => `t-${i}`)

		await taskLifecycleHandlers.deleteMultipleTasksWithIds!(ctx, { type: "deleteMultipleTasksWithIds", ids })

		expect(provider.deleteTaskWithId).toHaveBeenCalledTimes(20)
		for (const id of ids) {
			expect(provider.deleteTaskWithId).toHaveBeenCalledWith(id, true, { postState: false })
		}
		expect(postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it("catches and surfaces errors from deleteTaskWithId, exportTaskWithId, and exportCurrentTask", async () => {
		const { ctx } = makeContext({
			deleteTaskWithId: vi.fn().mockRejectedValue(new Error("delete fail")),
			exportTaskWithId: vi.fn().mockRejectedValue(new Error("export fail")),
		})

		await taskLifecycleHandlers.deleteTaskWithId!(ctx, { type: "deleteTaskWithId", text: "t-1" })
		expect(showErrorMessage).toHaveBeenCalledWith("Failed to delete task: delete fail")

		await taskLifecycleHandlers.exportTaskWithId!(ctx, { type: "exportTaskWithId", text: "t-2" })
		expect(showErrorMessage).toHaveBeenCalledWith("Failed to export task: export fail")

		await taskLifecycleHandlers.exportCurrentTask!(ctx, { type: "exportCurrentTask" })
		expect(showErrorMessage).toHaveBeenCalledWith("Failed to export task: export fail")
	})
})
