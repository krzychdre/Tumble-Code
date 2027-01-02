import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { readTaskSessionsFromStoragePath } from "../index.js"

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
})
