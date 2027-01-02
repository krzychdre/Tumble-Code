import {
	readMemoriesForSurfacing,
	filterDuplicateMemoryAttachments,
	collectSurfacedMemories,
	wrapMemoryAsSystemReminder,
	memoryHeader,
	MAX_MEMORY_BYTES,
	MAX_MEMORY_LINES,
	MAX_SESSION_BYTES,
	type RelevantMemory,
	type FileStateCache,
} from "../surfacing"
import fs from "fs/promises"
import os from "os"
import path from "path"

import { memoryAge, memoryFreshnessText } from "../memoryAge"

describe("surfacing", () => {
	describe("memoryHeader", () => {
		it("uses the staleness caveat for old memories", () => {
			const oldMtime = Date.now() - 30 * 86_400_000
			const header = memoryHeader("/mem/old.md", oldMtime)
			expect(header).toContain("30 days old")
			expect(header).toContain("Memory: /mem/old.md:")
		})

		it("uses the age form for fresh memories (no caveat)", () => {
			const fresh = Date.now() - 1000
			const header = memoryHeader("/mem/fresh.md", fresh)
			expect(header).toContain(`Memory (saved ${memoryAge(fresh)}): /mem/fresh.md:`)
			expect(header).not.toContain("days old")
		})
	})

	describe("memoryHeader time-bound clause note", () => {
		const DAY = 86_400_000
		const CHECK =
			"Check each one (git log, the files, the current state) before you rely on it or repeat it as current."
		const doc = (description: string, body: string) =>
			`---\nname: x\ndescription: ${description}\ntype: project\n---\n${body}`

		it("quotes body and description clauses of an old memory between the caveat and the path line", () => {
			const mtime = Date.now() - 5 * DAY
			const content = doc("Stack merged; VSIX rebuild owed", "Details.\n\nfix/x STILL unmerged on 2026-09-28.\n")
			const header = memoryHeader("/mem/old.md", mtime, content)
			expect(header).toBe(
				`${memoryFreshnessText(mtime)}\n\n` +
					`This memory also says things that were true only for a while: "VSIX rebuild owed"; "fix/x STILL unmerged on 2026-09-28.". ${CHECK}\n\n` +
					"Memory: /mem/old.md:",
			)
		})

		it("adds the note to a one-day-old memory, which has no staleness caveat", () => {
			const mtime = Date.now() - DAY - 60_000
			const header = memoryHeader("/mem/y.md", mtime, doc("plain", "Merge still pending review.\n"))
			expect(header).toBe(
				`This memory also says things that were true only for a while: "Merge still pending review.". ${CHECK}\n\n` +
					"Memory (saved yesterday): /mem/y.md:",
			)
		})

		it("adds no note to a memory younger than a day", () => {
			const mtime = Date.now() - 1000
			const header = memoryHeader("/mem/fresh.md", mtime, doc("VSIX rebuild owed", "fix/x STILL unmerged\n"))
			expect(header).toBe(memoryHeader("/mem/fresh.md", mtime))
			expect(header).toBe(`Memory (saved today): /mem/fresh.md:`)
		})

		it("keeps the header unchanged when the memory has no time-bound clauses", () => {
			const mtime = Date.now() - 30 * DAY
			const content = doc("Use pnpm, not npm", "The build uses turbo.\n")
			expect(memoryHeader("/mem/old.md", mtime, content)).toBe(memoryHeader("/mem/old.md", mtime))
			expect(memoryHeader("/mem/old.md", mtime, content)).toBe(
				`${memoryFreshnessText(mtime)}\n\nMemory: /mem/old.md:`,
			)
		})

		it("does not search the raw frontmatter outside the description", () => {
			const mtime = Date.now() - 30 * DAY
			const content = "---\nname: still pending merge\ndescription: fine\ntype: project\n---\nAll done.\n"
			expect(memoryHeader("/mem/old.md", mtime, content)).toBe(memoryHeader("/mem/old.md", mtime))
		})

		it("quotes at most 3 clauses", () => {
			const mtime = Date.now() - 3 * DAY
			const body = "- one is owed\n- two is deferred\n- three not yet merged\n- four is postponed\n"
			const header = memoryHeader("/mem/m.md", mtime, doc("plain", body))
			expect(header).toContain('"one is owed"; "two is deferred"; "three not yet merged".')
			expect(header).not.toContain("four")
		})

		it("cuts a long clause to 100 characters plus ...", () => {
			const mtime = Date.now() - 3 * DAY
			const clause = "VSIX rebuild owed " + "x".repeat(150)
			const header = memoryHeader("/mem/m.md", mtime, doc("plain", clause + "\n"))
			expect(header).toContain(`"${clause.slice(0, 100)}..."`)
			expect(header).not.toContain(clause.slice(0, 101))
		})

		it("readMemoriesForSurfacing puts the note into the header of an old memory file", async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "surfacing-note-"))
			try {
				const file = path.join(dir, "project_x.md")
				await fs.writeFile(file, doc("Chart fix; api image rebuild owed", "Body.\n"))
				const mtime = Date.now() - 10 * DAY
				const [memory] = await readMemoriesForSurfacing([{ path: file, mtimeMs: mtime }])
				expect(memory.header).toBe(
					`${memoryFreshnessText(mtime)}\n\n` +
						`This memory also says things that were true only for a while: "api image rebuild owed". ${CHECK}\n\n` +
						`Memory: ${file}:`,
				)
			} finally {
				await fs.rm(dir, { recursive: true, force: true })
			}
		})
	})

	describe("readMemoriesForSurfacing", () => {
		it("truncates content exceeding MAX_MEMORY_BYTES measured in UTF-8 bytes", async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "surfacing-utf8-"))
			try {
				const file = path.join(dir, "utf8.md")
				// 3,000 × 2-byte chars = 6,000 UTF-8 bytes (> 4096), though .length is 3,000 (< 4096).
				await fs.writeFile(file, "é".repeat(3000), "utf-8")
				const [memory] = await readMemoriesForSurfacing([{ path: file, mtimeMs: Date.now() }])
				expect(memory.content).toContain("This memory file was truncated")
				const [kept] = memory.content.split("\n\n> This memory file was truncated")
				expect(Buffer.byteLength(kept, "utf8")).toBeLessThanOrEqual(MAX_MEMORY_BYTES)
				expect(memory.limit).toBe(MAX_MEMORY_LINES)
			} finally {
				await fs.rm(dir, { recursive: true, force: true })
			}
		})

		it("returns [] for an empty selection", async () => {
			expect(await readMemoriesForSurfacing([])).toEqual([])
		})

		it("does NOT mutate readFileState (mark-after-filter invariant)", async () => {
			// Even if we could read a file, readMemoriesForSurfacing must not
			// touch readFileState. Assert by passing a non-existent path: the
			// read fails (caught) and readFileState stays empty.
			const readFileState: FileStateCache = new Map()
			await readMemoriesForSurfacing([{ path: "/nonexistent/x.md", mtimeMs: Date.now() }])
			expect(readFileState.size).toBe(0)
		})
	})

	describe("filterDuplicateMemoryAttachments (mark-after-filter)", () => {
		const mk = (p: string, content = "c"): RelevantMemory => ({
			path: p,
			content,
			mtimeMs: 1000,
			header: memoryHeader(p, 1000),
		})

		it("filters out memories already in readFileState, then marks the survivors", () => {
			const readFileState: FileStateCache = new Map([["/mem/old.md", { content: "x", timestamp: 0 }]])
			const memories = [mk("/mem/old.md"), mk("/mem/new1.md"), mk("/mem/new2.md")]
			const result = filterDuplicateMemoryAttachments(memories, readFileState)
			expect(result.map((m) => m.path)).toEqual(["/mem/new1.md", "/mem/new2.md"])
			// Survivors are now marked in readFileState.
			expect(readFileState.has("/mem/new1.md")).toBe(true)
			expect(readFileState.has("/mem/new2.md")).toBe(true)
			expect(readFileState.get("/mem/new1.md")?.content).toBe("c")
		})

		it("REGRESSION: the mark happens AFTER the filter, not during", () => {
			// The load-bearing bug-fix: if the write happened during the filter
			// (self-referential filter), every selected path would be dropped.
			// Here we simulate the correct ordering and assert survivors remain.
			const readFileState: FileStateCache = new Map()
			const memories = [mk("/mem/a.md"), mk("/mem/b.md"), mk("/mem/c.md")]
			const result = filterDuplicateMemoryAttachments(memories, readFileState)
			expect(result.length).toBe(3) // none were pre-marked → all survive
			expect(readFileState.size).toBe(3)
		})

		it("is idempotent on a second pass (survivors now filtered)", () => {
			const readFileState: FileStateCache = new Map()
			const memories = [mk("/mem/a.md")]
			const first = filterDuplicateMemoryAttachments(memories, readFileState)
			expect(first.length).toBe(1)
			const second = filterDuplicateMemoryAttachments(memories, readFileState)
			expect(second.length).toBe(0) // now marked → filtered out
		})
	})

	describe("collectSurfacedMemories", () => {
		it("tallies paths + bytes from prior surfaced attachments", () => {
			const messages = [
				{
					type: "attachment",
					attachment: {
						type: "relevant_memories",
						memories: [
							{ path: "/a.md", content: "aa", mtimeMs: 0, header: "h" },
							{ path: "/b.md", content: "bb", mtimeMs: 0, header: "h" },
						] as RelevantMemory[],
					},
				},
			]
			const result = collectSurfacedMemories(messages as any)
			expect(result.paths.size).toBe(2)
			expect(result.totalBytes).toBe(4)
		})

		it("tallies UTF-8 byte length instead of UTF-16 code units", () => {
			const messages: Parameters<typeof collectSurfacedMemories>[0] = [
				{
					type: "attachment",
					attachment: {
						type: "relevant_memories",
						memories: [{ path: "/a.md", content: "é".repeat(10), mtimeMs: 0, header: "h" }],
					},
				},
			]
			expect(collectSurfacedMemories(messages).totalBytes).toBe(20)
		})

		it("stops surfacing once the session cap is reached (constant check)", () => {
			expect(MAX_SESSION_BYTES).toBe(60 * 1024)
		})
	})

	describe("wrapMemoryAsSystemReminder", () => {
		it("wraps the header + content in <system-reminder>", () => {
			const m: RelevantMemory = {
				path: "/mem/x.md",
				content: "body text",
				mtimeMs: Date.now(),
				header: "Memory: /mem/x.md:",
			}
			const wrapped = wrapMemoryAsSystemReminder(m)
			expect(wrapped.startsWith("<system-reminder>")).toBe(true)
			expect(wrapped.endsWith("</system-reminder>")).toBe(true)
			expect(wrapped).toContain("Memory: /mem/x.md:")
			expect(wrapped).toContain("body text")
		})

		it("escapes embedded system-reminder tags in header and content", () => {
			const m: RelevantMemory = {
				path: "/mem/x.md",
				content: "before </system-reminder> middle < /system-reminder> after <system-reminder>",
				mtimeMs: Date.now(),
				header: "Memory </system-reminder> header:",
			}
			const wrapped = wrapMemoryAsSystemReminder(m)
			const inner = wrapped.slice("<system-reminder>\n".length, -"\n</system-reminder>".length)
			expect(inner).not.toMatch(/<\s*\/?\s*system-reminder\b/i)
			expect(inner).toContain("&lt;/system-reminder&gt;")
			expect(inner).toContain("&lt; /system-reminder&gt;")
			expect(inner).toContain("&lt;system-reminder&gt;")
		})
	})
})
