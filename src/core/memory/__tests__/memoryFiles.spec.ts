import fs from "fs/promises"
import os from "os"
import path from "path"

import * as coreFs from "@tumble-code/core/fs"

import {
	ARCHIVE_DIR_NAME,
	archiveMemory,
	copyToArchive,
	memoryFileName,
	rewriteMemoryBody,
	saveMemoryDraft,
	slugifyMemoryName,
	syncMemoryIndex,
} from "../memoryFiles"
import { scanMemoryFiles } from "../memoryScan"
import { writeStateEntries } from "../stateFile"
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

	it("syncMemoryIndex keeps lines that link a path, a URL or a document outside the memory dir", async () => {
		const index = [
			"- [Plan](../ai_plans/plan.md) - the plan",
			"- [Guide](https://example.com/guide.md) - upstream guide",
			"- [Docs](docs/a.md) - repo docs",
			"- [Gone](feedback_gone.md) - removed",
		].join("\n")
		await fs.writeFile(path.join(memDir, "MEMORY.md"), `${index}\n`)
		expect(await syncMemoryIndex(memDir, [])).toBe(1)
		expect(await fs.readFile(path.join(memDir, "MEMORY.md"), "utf-8")).toBe(
			`${index.split("\n").slice(0, 3).join("\n")}\n`,
		)
	})

	// A reader or a crash mid-write sees the old or the new file, never a cut one.
	it("replaces MEMORY.md and the state files instead of rewriting them in place", async () => {
		const inode = (file: string) => fs.stat(path.join(memDir, file), { bigint: true }).then((s) => s.ino)
		await fs.writeFile(path.join(memDir, "MEMORY.md"), "- [Gone](feedback_gone.md) - removed\n")
		await fs.writeFile(path.join(memDir, ".dream-pairs.json"), "{}")
		const [index, state] = [await inode("MEMORY.md"), await inode(".dream-pairs.json")]
		await syncMemoryIndex(memDir, [])
		await writeStateEntries(memDir, ".dream-pairs.json", { a: 1 })
		expect(await inode("MEMORY.md")).not.toBe(index)
		expect(await inode(".dream-pairs.json")).not.toBe(state)
	})

	it("indexes every note when several are saved at once (extraction and dream of other windows too)", async () => {
		const drafts = ["alpha", "beta", "gamma", "delta"].map((name) => ({
			type: "project" as const,
			name,
			description: `About ${name}`,
			body: name,
		}))
		await Promise.all(drafts.map((d) => saveMemoryDraft(memDir, d, [], "2026-12-01")))
		const index = await fs.readFile(path.join(memDir, "MEMORY.md"), "utf-8")
		expect(index.trimEnd().split("\n").sort()).toEqual(
			drafts.map((d) => `- [${d.name}](project_${d.name}.md) - About ${d.name}`).sort(),
		)
	})

	it("syncMemoryIndex does not double-count changes when the locked transaction retries", async () => {
		await write("feedback_a.md", "Rule A", "a")
		await fs.writeFile(path.join(memDir, "MEMORY.md"), "- [Gone](feedback_gone.md) - removed\n")
		const txSpy = vi.spyOn(coreFs, "withLockedJsonTransaction").mockImplementationOnce(async (_l, _f, fn) => {
			const writeJson: coreFs.LockedJsonWriter = async () => {}
			await fn(writeJson).catch(() => {})
			return fn(writeJson)
		})
		const writeSpy = vi.spyOn(coreFs, "writeFileAtomic").mockRejectedValueOnce(new Error("transient write failure"))
		try {
			const changes = await syncMemoryIndex(memDir, await scanMemoryFiles(memDir))
			expect(changes).toBe(2)
		} finally {
			writeSpy.mockRestore()
			txSpy.mockRestore()
		}
	})

	it("rewriteMemoryBody replaces the file atomically", async () => {
		await write("feedback_a.md", "Rule A", "old body")
		const [header] = await scanMemoryFiles(memDir)
		const beforeInode = (await fs.stat(header.filePath, { bigint: true })).ino
		await rewriteMemoryBody(header, "new body", "Updated rule")
		const afterInode = (await fs.stat(header.filePath, { bigint: true })).ino
		expect(afterInode).not.toBe(beforeInode)
		const content = await fs.readFile(header.filePath, "utf-8")
		expect(content).toContain("description: Updated rule")
		expect(content).toContain("new body")
	})

	it("archiveMemory and copyToArchive do not overwrite colliding names in the same millisecond", async () => {
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
		try {
			const sub1 = path.join(memDir, "sub1")
			const sub2 = path.join(memDir, "sub2")
			await fs.mkdir(sub1, { recursive: true })
			await fs.mkdir(sub2, { recursive: true })
			const f1 = path.join(sub1, "note.md")
			const f2 = path.join(sub2, "note.md")
			await fs.writeFile(f1, "first content")
			await fs.writeFile(f2, "second content")

			await copyToArchive(memDir, f1)
			await copyToArchive(memDir, f2)
			const headers = await scanMemoryFiles(memDir)
			await Promise.all(headers.map((h) => archiveMemory(memDir, h)))

			const archiveDir = path.join(memDir, ARCHIVE_DIR_NAME)
			const archived = await fs.readdir(archiveDir)
			expect(archived).toHaveLength(4)
			const contents = await Promise.all(
				archived.map((name) => fs.readFile(path.join(archiveDir, name), "utf-8")),
			)
			expect(contents.filter((c) => c === "first content")).toHaveLength(2)
			expect(contents.filter((c) => c === "second content")).toHaveLength(2)
		} finally {
			nowSpy.mockRestore()
		}
	})

	it("archiveMemory and copyToArchive fail with a clear error when collision attempts are exhausted", async () => {
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
		const eexist = () => Object.assign(new Error("EEXIST"), { code: "EEXIST" })
		const exdev = () => Object.assign(new Error("EXDEV"), { code: "EXDEV" })
		const copySpy = vi.spyOn(fs, "copyFile").mockRejectedValue(eexist())
		const linkSpy = vi.spyOn(fs, "link").mockRejectedValue(eexist())
		const accessSpy = vi.spyOn(fs, "access").mockResolvedValue(undefined)
		try {
			await write("feedback_a.md", "Rule A", "body")
			const [header] = await scanMemoryFiles(memDir)
			const baseTarget = path.join(memDir, ARCHIVE_DIR_NAME, "1700000000000_feedback_a.md")

			await expect(copyToArchive(memDir, header.filePath)).rejects.toThrow(baseTarget)
			expect(copySpy).toHaveBeenCalledTimes(1000)

			await expect(archiveMemory(memDir, header)).rejects.toThrow(baseTarget)
			expect(linkSpy).toHaveBeenCalledTimes(1000)

			linkSpy.mockRejectedValueOnce(exdev())
			await expect(archiveMemory(memDir, header)).rejects.toThrow(baseTarget)
			expect(accessSpy).toHaveBeenCalledTimes(1000)
		} finally {
			accessSpy.mockRestore()
			linkSpy.mockRestore()
			copySpy.mockRestore()
			nowSpy.mockRestore()
		}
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
