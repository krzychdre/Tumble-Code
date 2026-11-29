import fs from "fs/promises"
import os from "os"
import path from "path"

import {
	ARCHIVE_DIR_NAME,
	archiveMemory,
	memoryFileName,
	saveMemoryDraft,
	slugifyMemoryName,
	syncMemoryIndex,
} from "../memoryFiles"
import { scanMemoryFiles } from "../memoryScan"
import { DREAM_SYSTEM_PROMPT, consolidateMemories } from "../autoDream"
import { FILLERS, writeNotes } from "./dreamFixtures"

describe("memoryFiles", () => {
	let memDir: string

	beforeEach(async () => {
		memDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-memfiles-"))
	})

	afterEach(async () => {
		await fs.rm(memDir, { recursive: true, force: true })
	})

	async function write(name: string, description: string, body: string, type = "feedback") {
		await fs.writeFile(
			path.join(memDir, name),
			`---\nname: ${name}\ndescription: ${description}\ntype: ${type}\n---\n\n${body}\n`,
		)
	}

	it("slugifies model names into safe file names", () => {
		expect(slugifyMemoryName("Release Freeze!")).toBe("release_freeze")
		expect(slugifyMemoryName("../../etc/passwd")).toBe("etc_passwd")
		expect(slugifyMemoryName("***")).toBe("")
		expect(memoryFileName("user", "role")).toBe("user_role.md")
		expect(memoryFileName("user", "user_role")).toBe("user_role.md")
	})

	it("never writes outside the memory dir, whatever the model names the memory", async () => {
		const written = await saveMemoryDraft(
			memDir,
			{ type: "project", name: "../../outside", description: "d", body: "b" },
			[],
			"2026-09-25",
		)
		expect(written).toBe(path.join(memDir, "project_outside.md"))
	})

	it("syncMemoryIndex drops dead links, adds unindexed files and keeps hand-written lines", async () => {
		await write("feedback_a.md", "Rule A", "a")
		await write("feedback_b.md", "Rule B", "b")
		await fs.writeFile(
			path.join(memDir, "MEMORY.md"),
			"- [A](feedback_a.md) - my own hook\n- [Gone](feedback_gone.md) - removed\n",
		)
		const changes = await syncMemoryIndex(memDir, await scanMemoryFiles(memDir))
		expect(changes).toBe(2)
		expect(await fs.readFile(path.join(memDir, "MEMORY.md"), "utf-8")).toBe(
			"- [A](feedback_a.md) - my own hook\n- [feedback_b](feedback_b.md) - Rule B\n",
		)
		expect(await syncMemoryIndex(memDir, await scanMemoryFiles(memDir))).toBe(0)
	})

	it("archived memories disappear from the scan but stay on disk", async () => {
		await write("feedback_a.md", "Rule A", "a")
		const [header] = await scanMemoryFiles(memDir)
		await archiveMemory(memDir, header)
		expect(await scanMemoryFiles(memDir)).toEqual([])
		expect(await fs.readdir(path.join(memDir, ARCHIVE_DIR_NAME))).toHaveLength(1)
	})

	describe("dream consolidation", () => {
		const signal = new AbortController().signal

		// Unrelated notes, so the finder's word weights behave as in a real store.
		beforeEach(() => writeNotes(memDir, FILLERS.slice(0, 3)))

		it("makes no model call when nothing looks duplicated", async () => {
			await write("feedback_a.md", "Integration tests hit a real database", "x")
			await write("user_b.md", "Backend engineer writing Go", "y", "user")
			const query = vi.fn(async () => "KEEP")
			expect(await consolidateMemories(memDir, query, signal)).toEqual([])
			expect(query).not.toHaveBeenCalled()
		})

		it("a merged description that plain YAML would misread is quoted", async () => {
			await write("feedback_pnpm_only.md", "Use pnpm, never npm, in this repo", "Use pnpm.")
			await write("feedback_pnpm_not_npm.md", "Use pnpm not npm in this repo", "npm breaks the lockfile.")
			const query = vi.fn(async () => "MERGE\nRule: use pnpm\nUse pnpm.\nWhy: npm breaks the lockfile.")
			await consolidateMemories(memDir, query, signal)
			// Merged text is new memory text, so it is asked for in English.
			expect(DREAM_SYSTEM_PROMPT).toContain("Write the summary and the merged text in English")
			const [kept] = (await scanMemoryFiles(memDir)).filter((m) => m.type === "feedback")
			expect(await fs.readFile(kept.filePath, "utf-8")).toContain('description: "Rule: use pnpm"\n')
		})

		it("DROP archives the named file", async () => {
			await write("feedback_pnpm_only.md", "Use pnpm, never npm, in this repo", "x")
			await write("feedback_pnpm_not_npm.md", "Use pnpm not npm in this repo", "y")
			const drop = vi.fn(async () => "**DROP 2**")
			expect(await consolidateMemories(memDir, drop, signal)).toHaveLength(1)
			expect(await scanMemoryFiles(memDir)).toHaveLength(1 + 3)
		})
	})
})
