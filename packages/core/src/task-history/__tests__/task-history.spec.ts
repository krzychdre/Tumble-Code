import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import {
	extractRooCustomStoragePath,
	filterVisibleApiConversationMessages,
	isSafeTaskId,
	readApiConversationHistory,
	readRooCustomStoragePathSync,
	readTaskSessionsFromStoragePath,
} from "../index.js"

describe("readTaskSessionsFromStoragePath", () => {
	let tempDir: string

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-core-"))
	})

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	it("reads sessions from _index.json and sorts by timestamp descending", async () => {
		const tasksDir = path.join(tempDir, "tasks")
		await fs.mkdir(path.join(tasksDir, "a"), { recursive: true })
		await fs.mkdir(path.join(tasksDir, "b"), { recursive: true })

		await fs.writeFile(
			path.join(tasksDir, "_index.json"),
			JSON.stringify({
				entries: [
					{ id: "a", task: "Task A", ts: 100, status: "completed" },
					{ id: "b", task: "Task B", ts: 300, mode: "code" },
					{ id: "invalid", ts: 200 },
				],
			}),
		)

		const sessions = await readTaskSessionsFromStoragePath(tempDir)

		expect(sessions).toEqual([
			{ id: "b", task: "Task B", ts: 300, mode: "code", workspace: undefined, status: undefined },
			{ id: "a", task: "Task A", ts: 100, mode: undefined, workspace: undefined, status: "completed" },
		])
	})

	it("merges missing sessions from tasks/<id>/history_item.json", async () => {
		const tasksDir = path.join(tempDir, "tasks")
		await fs.mkdir(path.join(tasksDir, "a"), { recursive: true })
		await fs.mkdir(path.join(tasksDir, "c"), { recursive: true })

		await fs.writeFile(
			path.join(tasksDir, "_index.json"),
			JSON.stringify({
				entries: [{ id: "a", task: "Task A", ts: 100 }],
			}),
		)
		await fs.writeFile(
			path.join(tasksDir, "c", "history_item.json"),
			JSON.stringify({ id: "c", task: "Task C", ts: 500, workspace: "/tmp/project" }),
		)

		const sessions = await readTaskSessionsFromStoragePath(tempDir)

		expect(sessions).toEqual([
			{ id: "c", task: "Task C", ts: 500, workspace: "/tmp/project", mode: undefined, status: undefined },
			{ id: "a", task: "Task A", ts: 100, workspace: undefined, mode: undefined, status: undefined },
		])
	})

	it("removes stale index entries that have no on-disk task directory", async () => {
		const tasksDir = path.join(tempDir, "tasks")
		await fs.mkdir(path.join(tasksDir, "live"), { recursive: true })

		await fs.writeFile(
			path.join(tasksDir, "_index.json"),
			JSON.stringify({
				entries: [
					{ id: "stale", task: "Stale Task", ts: 999 },
					{ id: "live", task: "Live Task", ts: 100 },
				],
			}),
		)

		const sessions = await readTaskSessionsFromStoragePath(tempDir)

		expect(sessions).toEqual([
			{ id: "live", task: "Live Task", ts: 100, workspace: undefined, mode: undefined, status: undefined },
		])
	})

	it("ignores malformed JSON and invalid history entries", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const tasksDir = path.join(tempDir, "tasks")
		await fs.mkdir(path.join(tasksDir, "good"), { recursive: true })
		await fs.mkdir(path.join(tasksDir, "bad-json"), { recursive: true })
		await fs.mkdir(path.join(tasksDir, "bad-shape"), { recursive: true })

		await fs.writeFile(path.join(tasksDir, "_index.json"), "{not-valid-json")
		await fs.writeFile(
			path.join(tasksDir, "good", "history_item.json"),
			JSON.stringify({ id: "good", task: "Good Task", ts: 10, status: "active" }),
		)
		await fs.writeFile(path.join(tasksDir, "bad-json", "history_item.json"), "{oops")
		await fs.writeFile(
			path.join(tasksDir, "bad-shape", "history_item.json"),
			JSON.stringify({ id: "bad-shape", task: 123, ts: "not-a-number" }),
		)

		const sessions = await readTaskSessionsFromStoragePath(tempDir)

		expect(sessions).toEqual([
			{ id: "good", task: "Good Task", ts: 10, workspace: undefined, mode: undefined, status: "active" },
		])
		// Corrupt files are skipped quietly.
		expect(error).not.toHaveBeenCalled()
		error.mockRestore()
	})

	it("treats an empty or null _index.json as no index and falls back to the task directories", async () => {
		for (const indexText of ["", "null"]) {
			const tasksDir = path.join(tempDir, "tasks")
			await fs.rm(tasksDir, { recursive: true, force: true })
			await fs.mkdir(path.join(tasksDir, "only"), { recursive: true })
			await fs.writeFile(path.join(tasksDir, "_index.json"), indexText)
			await fs.writeFile(
				path.join(tasksDir, "only", "history_item.json"),
				JSON.stringify({ id: "only", task: "Only Task", ts: 7 }),
			)

			const sessions = await readTaskSessionsFromStoragePath(tempDir)

			expect(sessions).toEqual([
				{ id: "only", task: "Only Task", ts: 7, workspace: undefined, mode: undefined, status: undefined },
			])
		}
	})

	it("returns an empty list when tasks directory does not exist", async () => {
		await expect(readTaskSessionsFromStoragePath(tempDir)).resolves.toEqual([])
	})

	it("prunes stale index entries when tasks directory exists but is empty", async () => {
		const tasksDir = path.join(tempDir, "tasks")
		await fs.mkdir(tasksDir, { recursive: true })
		await fs.writeFile(
			path.join(tasksDir, "_index.json"),
			JSON.stringify({
				entries: [{ id: "stale", task: "Deleted Task", ts: 999 }],
			}),
		)

		await expect(readTaskSessionsFromStoragePath(tempDir)).resolves.toEqual([])
	})

	it("ignores unsafe directory names and index entries", async () => {
		const tasksDir = path.join(tempDir, "tasks")
		await fs.mkdir(path.join(tasksDir, "_internal"), { recursive: true })
		await fs.mkdir(path.join(tasksDir, ".hidden"), { recursive: true })
		await fs.mkdir(path.join(tasksDir, "safe-1"), { recursive: true })
		await fs.writeFile(
			path.join(tasksDir, "_index.json"),
			JSON.stringify({
				entries: [
					{ id: "../escape", task: "Traversal", ts: 999 },
					{ id: ".hidden", task: "Hidden", ts: 888 },
					{ id: "safe-1", task: "Safe Task", ts: 100 },
				],
			}),
		)

		const sessions = await readTaskSessionsFromStoragePath(tempDir)
		expect(sessions.map((s) => s.id)).toEqual(["safe-1"])
	})
})

describe("isSafeTaskId", () => {
	it.each(["0190c6d5-8b5a-7c3e-9f00-112233445566", "1700000000000", "task-123", "abc.def_1"])("accepts %j", (id) => {
		expect(isSafeTaskId(id)).toBe(true)
	})

	it.each([".", "..", ".hidden", "_private", "../escape", "a/b", "a\\b", "", "x".repeat(129), 42, null, undefined])(
		"rejects %j",
		(id) => {
			expect(isSafeTaskId(id)).toBe(false)
		},
	)
})

describe("extractRooCustomStoragePath and readRooCustomStoragePathSync", () => {
	let tempDir: string

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-custom-storage-"))
	})

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	it("prefers vscode.settings.customStoragePath and trims whitespace", () => {
		expect(
			extractRooCustomStoragePath({
				customStoragePath: "/top-level",
				vscode: { settings: { customStoragePath: " /nested " } },
			}),
		).toBe("/nested")
	})

	it("falls back to top-level customStoragePath when nested value is absent or blank", () => {
		expect(
			extractRooCustomStoragePath({
				customStoragePath: " /top-level ",
				vscode: { settings: { customStoragePath: "   " } },
			}),
		).toBe("/top-level")
		expect(extractRooCustomStoragePath({ customStoragePath: "/only-top" })).toBe("/only-top")
	})

	it("returns undefined for missing, malformed, or unset settings", async () => {
		expect(extractRooCustomStoragePath(null)).toBeUndefined()
		expect(extractRooCustomStoragePath({})).toBeUndefined()
		expect(extractRooCustomStoragePath({ customStoragePath: 123 })).toBeUndefined()
		expect(readRooCustomStoragePathSync(path.join(tempDir, "missing.json"))).toBeUndefined()

		const badFile = path.join(tempDir, "bad.json")
		await fs.writeFile(badFile, "{not json")
		expect(readRooCustomStoragePathSync(badFile)).toBeUndefined()

		const goodFile = path.join(tempDir, "settings.json")
		await fs.writeFile(goodFile, JSON.stringify({ customStoragePath: " /from-disk " }))
		expect(readRooCustomStoragePathSync(goodFile)).toBe("/from-disk")
	})
})

describe("readApiConversationHistory", () => {
	let tempDir: string

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "api-history-"))
	})

	afterEach(async () => {
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	it("returns messages for a valid JSON array", async () => {
		const file = path.join(tempDir, "api_conversation_history.json")
		await fs.writeFile(file, JSON.stringify([{ role: "user", content: "hello" }]))

		await expect(readApiConversationHistory(file)).resolves.toEqual({
			ok: true,
			messages: [{ role: "user", content: "hello" }],
		})
	})

	it("reports missing files, invalid JSON, and non-array payloads separately", async () => {
		await expect(readApiConversationHistory(path.join(tempDir, "missing.json"))).resolves.toMatchObject({
			ok: false,
			reason: "missing",
		})

		const badJson = path.join(tempDir, "bad.json")
		await fs.writeFile(badJson, "{oops")
		await expect(readApiConversationHistory(badJson)).resolves.toMatchObject({
			ok: false,
			reason: "invalid-json",
		})

		const nonArray = path.join(tempDir, "object.json")
		await fs.writeFile(nonArray, JSON.stringify({ corrupt: true }))
		await expect(readApiConversationHistory(nonArray)).resolves.toEqual({
			ok: false,
			reason: "not-array",
			valueType: "object",
		})
	})
})

describe("filterVisibleApiConversationMessages", () => {
	it("drops non-objects, truncation markers, and messages with present condense/truncation parents", () => {
		const messages = [
			null as unknown as Record<string, unknown>,
			{ role: "user", content: "hidden condense", condenseParent: "c-1" },
			{ role: "user", content: "orphan condense", condenseParent: "c-missing" },
			{ role: "assistant", content: "summary", isSummary: true, condenseId: "c-1" },
			{ role: "user", content: "hidden truncation", truncationParent: "t-1" },
			{ role: "user", content: "orphan truncation", truncationParent: "t-missing" },
			{ role: "assistant", content: "marker", isTruncationMarker: true, truncationId: "t-1" },
			{ role: "assistant", content: "latest" },
		]

		const visible = filterVisibleApiConversationMessages(messages)
		expect(visible.map((m) => m.content)).toEqual(["orphan condense", "summary", "orphan truncation", "latest"])
	})
})
