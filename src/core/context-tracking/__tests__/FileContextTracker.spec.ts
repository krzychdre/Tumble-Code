import * as path from "path"
import * as vscode from "vscode"
import fs from "fs/promises"
import { safeWriteJson } from "@tumble-code/core/fs"

import { FileContextTracker } from "../FileContextTracker"
import { fileExistsAtPath } from "../../../utils/fs"
import type { ClineProvider } from "../../webview/ClineProvider"

vi.mock("@tumble-code/core/fs", () => ({
	safeWriteJson: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn(),
	},
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(false),
}))

vi.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vi.fn().mockImplementation(async (base: string, id: string) => path.join(base, "tasks", id)),
}))

vi.mock("vscode", () => ({
	Uri: {
		file: vi.fn((fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` })),
	},
	workspace: {
		workspaceFolders: [{ uri: { fsPath: "/workspace" } }],
		createFileSystemWatcher: vi.fn(),
	},
	RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
		return { base, pattern }
	}),
}))

describe("FileContextTracker", () => {
	let changeHandler: ((uri: vscode.Uri) => void) | undefined
	let watcher: {
		onDidChange: ReturnType<typeof vi.fn>
		dispose: ReturnType<typeof vi.fn>
	}
	let changeDisposable: { dispose: ReturnType<typeof vi.fn> }
	let provider: ClineProvider
	let tracker: FileContextTracker

	beforeEach(() => {
		vi.clearAllMocks()
		vi.useFakeTimers()
		changeHandler = undefined
		changeDisposable = { dispose: vi.fn() }
		watcher = {
			onDidChange: vi.fn((cb: (uri: vscode.Uri) => void) => {
				changeHandler = cb
				return changeDisposable
			}),
			dispose: vi.fn(),
		}
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockReturnValue(
			watcher as unknown as vscode.FileSystemWatcher,
		)
		vi.mocked(fileExistsAtPath).mockResolvedValue(false)
		provider = {
			contextProxy: {
				globalStorageUri: { fsPath: "/storage" },
			},
		} as unknown as ClineProvider
		tracker = new FileContextTracker(provider, "task-1")
	})

	afterEach(() => {
		tracker.dispose()
		vi.useRealTimers()
	})

	it("uses a single workspace-scoped watcher for multiple tracked files and ignores untracked files", async () => {
		await tracker.trackFileContext("src/a.ts", "read_tool")
		await tracker.trackFileContext("src/b.ts", "read_tool")
		await tracker.trackFileContext("src/c.ts", "read_tool")

		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(1)
		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith({
			base: "/workspace",
			pattern: "**/*",
		})

		// Untracked file event is ignored.
		changeHandler?.({ fsPath: "/workspace/src/untracked.ts" } as vscode.Uri)
		expect(tracker.hasRecentlyModifiedFile("src/untracked.ts")).toBe(false)

		// Tracked file event is recorded.
		changeHandler?.({ fsPath: "/workspace/src/b.ts" } as vscode.Uri)
		expect(tracker.hasRecentlyModifiedFile("src/b.ts")).toBe(true)

		tracker.dispose()
		expect(changeDisposable.dispose).toHaveBeenCalledTimes(1)
		expect(watcher.dispose).toHaveBeenCalledTimes(1)
	})

	it("upserts the latest entry per path instead of appending stale duplicates", async () => {
		await tracker.trackFileContext("src/a.ts", "read_tool")
		await tracker.trackFileContext("src/a.ts", "roo_edited")
		await tracker.trackFileContext("src/a.ts", "user_edited")
		await tracker.trackFileContext("src/a.ts", "read_tool")

		const metadata = await tracker.getTaskMetadata("task-1")
		expect(metadata.files_in_context).toHaveLength(1)
		expect(metadata.files_in_context[0]).toMatchObject({
			path: "src/a.ts",
			record_state: "active",
			record_source: "read_tool",
		})
		expect(metadata.files_in_context[0].roo_read_date).not.toBeNull()
		expect(metadata.files_in_context[0].roo_edit_date).not.toBeNull()
		expect(metadata.files_in_context[0].user_edit_date).not.toBeNull()
		// Initial disk read happened once (served from memory afterward).
		expect(fs.readFile).not.toHaveBeenCalled()
		expect(fileExistsAtPath).toHaveBeenCalledTimes(1)
	})

	it("preserves read eligibility in getFilesReadByRoo after edits while excluding roo_edited-only files", async () => {
		await tracker.trackFileContext("src/read-then-roo.ts", "read_tool")
		await tracker.trackFileContext("src/read-then-roo.ts", "roo_edited")

		await tracker.trackFileContext("src/read-then-user.ts", "file_mentioned")
		await tracker.trackFileContext("src/read-then-user.ts", "user_edited")

		await tracker.trackFileContext("src/only-edited.ts", "roo_edited")

		const readFiles = await tracker.getFilesReadByRoo()
		expect(readFiles).toContain("src/read-then-roo.ts")
		expect(readFiles).toContain("src/read-then-user.ts")
		expect(readFiles).not.toContain("src/only-edited.ts")
	})

	it("matches absolute paths inside cwd via the workspace watcher and falls back to per-file watchers outside cwd", async () => {
		await tracker.trackFileContext("/workspace/src/abs.ts", "read_tool")
		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(1)

		changeHandler?.({ fsPath: "/workspace/src/abs.ts" } as vscode.Uri)
		expect(tracker.hasRecentlyModifiedFile("/workspace/src/abs.ts")).toBe(true)

		let externalChange: ((uri: vscode.Uri) => void) | undefined
		const externalDisposable = { dispose: vi.fn() }
		const externalWatcher = {
			onDidChange: vi.fn((cb: (uri: vscode.Uri) => void) => {
				externalChange = cb
				return externalDisposable
			}),
			dispose: vi.fn(),
		}
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockReturnValueOnce(
			externalWatcher as unknown as vscode.FileSystemWatcher,
		)

		await tracker.trackFileContext("/other/repo/ext.ts", "read_tool")
		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(2)
		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenLastCalledWith({
			base: path.resolve("/other/repo"),
			pattern: "ext.ts",
		})

		externalChange?.({ fsPath: "/other/repo/ext.ts" } as vscode.Uri)
		expect(tracker.hasRecentlyModifiedFile("/other/repo/ext.ts")).toBe(true)

		tracker.dispose()
		expect(externalDisposable.dispose).toHaveBeenCalledTimes(1)
		expect(externalWatcher.dispose).toHaveBeenCalledTimes(1)
	})

	it("clears metadataLoadPromise after a transient load rejection", async () => {
		const storage = await import("../../../utils/storage")
		vi.mocked(storage.getTaskDirectoryPath)
			.mockRejectedValueOnce(new Error("transient fs error"))
			.mockResolvedValueOnce("/storage/tasks/task-1")

		await expect(tracker.getTaskMetadata("task-1")).rejects.toThrow("transient fs error")
		await expect(tracker.getTaskMetadata("task-1")).resolves.toEqual({ files_in_context: [] })
	})

	it("does not schedule timers or create watchers after dispose", async () => {
		tracker.dispose()
		vi.mocked(safeWriteJson).mockClear()
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockClear()

		await tracker.trackFileContext("src/after-dispose.ts", "read_tool")
		await vi.advanceTimersByTimeAsync(2000)

		expect(safeWriteJson).not.toHaveBeenCalled()
		expect(vscode.workspace.createFileSystemWatcher).not.toHaveBeenCalled()
	})

	it("debounces safeWriteJson calls, serializes writes, and flushes on dispose", async () => {
		await tracker.trackFileContext("src/a.ts", "read_tool")
		await tracker.trackFileContext("src/b.ts", "read_tool")
		await tracker.trackFileContext("src/c.ts", "read_tool")

		// No immediate write while within debounce window.
		expect(safeWriteJson).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(1000)
		expect(safeWriteJson).toHaveBeenCalledTimes(1)
		expect(vi.mocked(safeWriteJson).mock.calls[0][1]).toEqual({
			files_in_context: expect.arrayContaining([
				expect.objectContaining({ path: "src/a.ts" }),
				expect.objectContaining({ path: "src/b.ts" }),
				expect.objectContaining({ path: "src/c.ts" }),
			]),
		})

		// Another mutation flushed immediately by dispose().
		await tracker.trackFileContext("src/d.ts", "read_tool")
		expect(safeWriteJson).toHaveBeenCalledTimes(1)

		tracker.dispose()
		await Promise.resolve()
		await Promise.resolve()
		expect(safeWriteJson).toHaveBeenCalledTimes(2)
	})

	it("treats double-dot-prefixed files inside cwd as in-workspace paths", async () => {
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockClear()
		await tracker.trackFileContext("..foo.ts", "read_tool")
		// Only the workspace watcher should be created, not an external single-file watcher.
		expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(1)
		const externalWatchers = (tracker as unknown as { externalWatchers: Map<string, unknown> }).externalWatchers
		expect(externalWatchers.size).toBe(0)
	})
})
