import { describe, it, expect, beforeEach, vi } from "vitest"

import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"

import type { SubagentSummary } from "@tumble-code/types"

// We mock vscode only to satisfy the import chain in `../../utils/storage`
// (getStorageBasePath reads vscode.workspace.getConfiguration). The actual
// test uses a real temp directory via the custom-storage-path config knob,
// so storage writes hit the real fs.
vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue(""), // no custom storage path → use default
		}),
	},
	window: { showErrorMessage: vi.fn() },
}))

import {
	mergeSubagentSummaries,
	loadSubagentSummaries,
	getSubagentSummariesFilePath,
	SUBAGENTS_SIDECAR_FILENAME,
	loadSubagentTranscript,
	isSafeSubagentTaskId,
} from "../subagentSummariesStore"

function makeSummary(overrides: Partial<SubagentSummary> = {}): SubagentSummary {
	return {
		taskId: "child-1",
		parentTaskId: "parent-1",
		index: 0,
		mode: "ask",
		description: "do thing",
		status: "completed",
		tokensIn: 100,
		tokensOut: 200,
		totalCost: 0.001,
		startedAt: 1,
		lastActivityAt: 2,
		finalMessage: "result text",
		...overrides,
	}
}

describe("subagentSummariesStore", () => {
	let tmpRoot: string

	beforeEach(async () => {
		tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "subagent-store-"))
	})

	describe("mergeSubagentSummaries + loadSubagentSummaries round-trip", () => {
		it("persists and reloads a list of summaries", async () => {
			const summaries = [
				makeSummary({ taskId: "c1", index: 0, status: "completed" }),
				makeSummary({ taskId: "c2", index: 1, status: "failed", finalMessage: "boom" }),
			]
			await mergeSubagentSummaries(tmpRoot, "parent-1", summaries)

			const loaded = await loadSubagentSummaries(tmpRoot, "parent-1")
			expect(loaded).toHaveLength(2)
			expect(loaded.map((s) => s.taskId)).toEqual(["c1", "c2"])
			expect(loaded[1].status).toBe("failed")
			expect(loaded[1].finalMessage).toBe("boom")
		})

		it("keeps the rows of earlier fan-outs and replaces a row with the same task id", async () => {
			await mergeSubagentSummaries(tmpRoot, "parent-1", [
				makeSummary({ taskId: "run1-a", runId: "r1", index: 0 }),
				makeSummary({ taskId: "run1-b", runId: "r1", index: 1, status: "running" }),
			])
			await mergeSubagentSummaries(tmpRoot, "parent-1", [
				makeSummary({ taskId: "run1-b", runId: "r1", index: 1, status: "failed" }),
				makeSummary({ taskId: "run2-a", runId: "r2", index: 0 }),
			])
			const loaded = await loadSubagentSummaries(tmpRoot, "parent-1")
			expect(loaded.map((s) => [s.taskId, s.status])).toEqual([
				["run1-a", "completed"],
				["run1-b", "failed"],
				["run2-a", "completed"],
			])
		})

		it("does not save queued placeholders", async () => {
			await mergeSubagentSummaries(tmpRoot, "parent-1", [
				makeSummary({ taskId: "queued:parent-1:r1:0", status: "cancelled" }),
				makeSummary({ taskId: "c1" }),
			])
			expect((await loadSubagentSummaries(tmpRoot, "parent-1")).map((s) => s.taskId)).toEqual(["c1"])
		})

		it("keeps sidecars for different parents independent", async () => {
			await mergeSubagentSummaries(tmpRoot, "parent-1", [makeSummary({ taskId: "c1" })])
			await mergeSubagentSummaries(tmpRoot, "parent-2", [makeSummary({ taskId: "c2", parentTaskId: "parent-2" })])
			expect((await loadSubagentSummaries(tmpRoot, "parent-1")).map((s) => s.taskId)).toEqual(["c1"])
			expect((await loadSubagentSummaries(tmpRoot, "parent-2")).map((s) => s.taskId)).toEqual(["c2"])
		})
	})

	describe("loadSubagentSummaries graceful degradation", () => {
		it("returns [] when the sidecar does not exist (pre-fix history item)", async () => {
			const loaded = await loadSubagentSummaries(tmpRoot, "never-fanned-out")
			expect(loaded).toEqual([])
			await expect(fs.access(path.join(tmpRoot, "tasks", "never-fanned-out"))).rejects.toThrow()
		})

		it("serializes concurrent mergeSubagentSummaries calls without losing entries", async () => {
			await Promise.all([
				mergeSubagentSummaries(tmpRoot, "parent-concurrent", [makeSummary({ taskId: "c1", index: 0 })]),
				mergeSubagentSummaries(tmpRoot, "parent-concurrent", [makeSummary({ taskId: "c2", index: 1 })]),
			])
			const loaded = await loadSubagentSummaries(tmpRoot, "parent-concurrent")
			expect(loaded.map((s) => s.taskId).sort()).toEqual(["c1", "c2"])
		})

		it("returns [] when the sidecar is not valid JSON (corrupt file, never throws)", async () => {
			const filePath = await getSubagentSummariesFilePath(tmpRoot, "parent-1")
			await fs.writeFile(filePath, "{not valid json", "utf8")
			const loaded = await loadSubagentSummaries(tmpRoot, "parent-1")
			expect(loaded).toEqual([])
		})

		it("returns [] when the sidecar JSON is not an array", async () => {
			const filePath = await getSubagentSummariesFilePath(tmpRoot, "parent-1")
			await fs.writeFile(filePath, JSON.stringify({ not: "an array" }), "utf8")
			const loaded = await loadSubagentSummaries(tmpRoot, "parent-1")
			expect(loaded).toEqual([])
		})

		it("filters out entries that do not look like summaries (loose shape guard)", async () => {
			const filePath = await getSubagentSummariesFilePath(tmpRoot, "parent-1")
			await fs.writeFile(
				filePath,
				JSON.stringify([
					makeSummary({ taskId: "good" }),
					{ taskId: "no-parent", index: 0 }, // missing parentTaskId
					{ not: "a summary" },
					null,
					"string-entry",
				]),
				"utf8",
			)
			const loaded = await loadSubagentSummaries(tmpRoot, "parent-1")
			expect(loaded.map((s) => s.taskId)).toEqual(["good"])
		})
	})

	describe("getSubagentSummariesFilePath", () => {
		it("resolves to <storageBasePath>/tasks/<parentTaskId>/subagents.json", async () => {
			const filePath = await getSubagentSummariesFilePath(tmpRoot, "parent-1")
			expect(filePath).toBe(path.join(tmpRoot, "tasks", "parent-1", SUBAGENTS_SIDECAR_FILENAME))
			expect(path.basename(filePath)).toBe(SUBAGENTS_SIDECAR_FILENAME)
		})

		it("creates the parent task directory if it does not exist", async () => {
			const filePath = await getSubagentSummariesFilePath(tmpRoot, "parent-1")
			// The file does not need to exist, but the directory must have
			// been created (mergeSubagentSummaries relies on this).
			const dir = path.dirname(filePath)
			const stat = await fs.stat(dir)
			expect(stat.isDirectory()).toBe(true)
		})

		it("rejects an empty storage path instead of writing a relative path", async () => {
			// `path.join("", "tasks", id)` is relative, which would create the
			// sidecar under the process cwd (the repo, when running tests).
			await expect(getSubagentSummariesFilePath("", "parent-1")).rejects.toThrow(/globalStoragePath is required/)
			await expect(mergeSubagentSummaries("", "parent-1", [makeSummary()])).rejects.toThrow(
				/globalStoragePath is required/,
			)
			expect(await loadSubagentSummaries("", "parent-1")).toEqual([])
		})
	})

	// Older fan-outs kept each child's messages under the parent; they are
	// still read for those runs.
	describe("loadSubagentTranscript (legacy copy under the parent)", () => {
		const messages = [{ ts: 1, type: "say" as const, say: "text" as const, text: "did it" }]
		const legacyDir = () => path.join(tmpRoot, "tasks", "parent-1", "subagents")

		it("reads a transcript kept under the parent", async () => {
			await fs.mkdir(legacyDir(), { recursive: true })
			await fs.writeFile(path.join(legacyDir(), "child-1.json"), JSON.stringify(messages))

			expect(await loadSubagentTranscript(tmpRoot, "parent-1", "child-1")).toEqual(messages)
		})

		it("returns an empty list without a transcript or with an unreadable one, creating nothing", async () => {
			expect(await loadSubagentTranscript(tmpRoot, "parent-1", "child-1")).toEqual([])
			await expect(fs.access(path.join(tmpRoot, "tasks", "parent-1"))).rejects.toThrow()
			await fs.mkdir(legacyDir(), { recursive: true })
			await fs.writeFile(path.join(legacyDir(), "child-1.json"), "{not json")
			expect(await loadSubagentTranscript(tmpRoot, "parent-1", "child-1")).toEqual([])
		})

		// The id arrives from the webview: it must not name a file elsewhere.
		it("rejects a child id that leaves the transcripts directory", async () => {
			await fs.writeFile(path.join(tmpRoot, "secret.json"), JSON.stringify([{ ts: 9 }]))
			expect(await loadSubagentTranscript(tmpRoot, "parent-1", "../../../secret")).toEqual([])
			expect(await loadSubagentTranscript(tmpRoot, "parent-1", "..")).toEqual([])
		})
	})

	describe("isSafeSubagentTaskId", () => {
		it("accepts a plain id and rejects separators, dot names and empty", () => {
			expect(isSafeSubagentTaskId("019a-child")).toBe(true)
			for (const id of ["", ".", "..", "../x", "a/b", ".hidden"]) {
				expect(isSafeSubagentTaskId(id)).toBe(false)
			}
		})
	})
})
