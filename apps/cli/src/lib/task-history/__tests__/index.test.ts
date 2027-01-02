import { readTaskSessionsFromStoragePath } from "@tumble-code/core/cli"

import { loadSettings } from "@/lib/storage/index.js"

import { filterSessionsForWorkspace, readWorkspaceTaskSessions, resolveWorkspaceResumeSessionId } from "../index.js"

vi.mock("@tumble-code/core/cli", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tumble-code/core/cli")>()
	return {
		...actual,
		readTaskSessionsFromStoragePath: vi.fn(),
	}
})

vi.mock("@/lib/storage/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/storage/index.js")>()
	return {
		...actual,
		loadSettings: vi.fn(async () => ({})),
	}
})

describe("task history workspace helpers", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(loadSettings).mockResolvedValue({})
	})

	it("filters sessions to the current workspace and sorts newest first", () => {
		const result = filterSessionsForWorkspace(
			[
				{ id: "a", task: "A", ts: 10, workspace: "/workspace/project" },
				{ id: "b", task: "B", ts: 30, workspace: "/workspace/project/" },
				{ id: "c", task: "C", ts: 20, workspace: "/workspace/other" },
				{ id: "d", task: "D", ts: 40 },
			],
			"/workspace/project",
		)

		expect(result.map((session) => session.id)).toEqual(["b", "a"])
	})

	it("reads from storage path and applies workspace filtering", async () => {
		vi.mocked(readTaskSessionsFromStoragePath).mockResolvedValue([
			{ id: "a", task: "A", ts: 10, workspace: "/workspace/project" },
			{ id: "b", task: "B", ts: 30, workspace: "/workspace/other" },
		])

		const result = await readWorkspaceTaskSessions("/workspace/project", "/custom/storage")

		expect(readTaskSessionsFromStoragePath).toHaveBeenCalledWith("/custom/storage")
		expect(result).toEqual([{ id: "a", task: "A", ts: 10, workspace: "/workspace/project" }])
	})

	it("honors settings.vscode.settings.customStoragePath when no explicit storagePath is provided", async () => {
		vi.mocked(loadSettings).mockResolvedValue({
			vscode: {
				settings: {
					customStoragePath: " /configured/custom-storage ",
				},
			},
		} as never)
		vi.mocked(readTaskSessionsFromStoragePath).mockResolvedValue([
			{ id: "s1", task: "Custom storage task", ts: 42, workspace: "/workspace/project" },
		])

		const result = await readWorkspaceTaskSessions("/workspace/project")

		expect(readTaskSessionsFromStoragePath).toHaveBeenCalledWith("/configured/custom-storage")
		expect(result).toEqual([{ id: "s1", task: "Custom storage task", ts: 42, workspace: "/workspace/project" }])
	})

	it("falls back to top-level settings.customStoragePath when vscode.settings.customStoragePath is absent", async () => {
		vi.mocked(loadSettings).mockResolvedValue({
			customStoragePath: " /configured/top-level-storage ",
		} as never)
		vi.mocked(readTaskSessionsFromStoragePath).mockResolvedValue([
			{ id: "s2", task: "Top-level custom storage task", ts: 43, workspace: "/workspace/project" },
		])

		const result = await readWorkspaceTaskSessions("/workspace/project")

		expect(readTaskSessionsFromStoragePath).toHaveBeenCalledWith("/configured/top-level-storage")
		expect(result).toEqual([
			{ id: "s2", task: "Top-level custom storage task", ts: 43, workspace: "/workspace/project" },
		])
	})

	it("resolves explicit session id only when it exists in current workspace sessions", () => {
		const sessions = [
			{ id: "a", task: "A", ts: 10, workspace: "/workspace/project" },
			{ id: "b", task: "B", ts: 20, workspace: "/workspace/project" },
		]

		expect(resolveWorkspaceResumeSessionId(sessions, "a")).toBe("a")
		expect(() => resolveWorkspaceResumeSessionId(sessions, "missing")).toThrow(
			"Session not found in current workspace",
		)
	})

	it("resolves continue to most recent session and errors when no sessions exist", () => {
		const sessions = [
			{ id: "newer", task: "Newer", ts: 30, workspace: "/workspace/project" },
			{ id: "older", task: "Older", ts: 10, workspace: "/workspace/project" },
		]

		expect(resolveWorkspaceResumeSessionId(sessions)).toBe("newer")
		expect(() => resolveWorkspaceResumeSessionId([])).toThrow("No previous tasks found to continue")
	})
})
