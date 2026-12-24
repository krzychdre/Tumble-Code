import type { DiffResult } from "../../../../shared/tools"
import { MultiSearchReplaceDiffStrategy } from "../multi-search-replace"

// Most real failed blocks quoted text that is in the file, but only as a part of a long prose line.

const block = (search: string, replace: string, startLine?: number) =>
	`<<<<<<< SEARCH\n${startLine ? `:start_line:${startLine}\n-------\n` : ""}${search}\n=======\n${replace}\n>>>>>>> REPLACE`

const apply = (file: string, ...blocks: string[]) =>
	new MultiSearchReplaceDiffStrategy().applyDiff(file, blocks.join("\n\n"))

const failedBlocks = (result: DiffResult) =>
	(result.failParts ?? []).map((part) => (part.success ? {} : { blockIndex: part.blockIndex, error: part.error }))

describe("MultiSearchReplaceDiffStrategy - SEARCH text that is part of a line", () => {
	it.each([
		{
			name: "one word of a line",
			file: "# Raport\n\nKomantarze: brak uwag.\n",
			diff: block("Komantarze", "Komentarze", 3),
			content: "# Raport\n\nKomentarze: brak uwag.\n",
			fragment: { startLine: 3, endLine: 3 },
		},
		{
			name: "the beginning of an indented line, without a :start_line:",
			file: "intro\n\t- first item, and a long rest\nend",
			diff: block("- first item", "- 1st item"),
			content: "intro\n\t- 1st item, and a long rest\nend",
			fragment: { startLine: 2, endLine: 2 },
		},
		{
			name: "several lines starting and ending inside a line",
			file: "a\nKeep this. Old one\n  middle\nold end. Keep that.\nz",
			diff: block("Old one\n  middle\nold end.", "New end.", 2),
			content: "a\nKeep this. New end. Keep that.\nz",
			fragment: { startLine: 2, endLine: 2 },
		},
		{
			name: "replacement lines keep their own indentation",
			file: "\t\tcall(one, two)\nz",
			diff: block("one, two", "  one,\n    two\n", 1),
			content: "\t\tcall(  one,\n    two\n)\nz",
			fragment: { startLine: 1, endLine: 3 },
		},
		{
			name: "deletion of a part of a line",
			file: "a\nkeep (drop) keep\nz",
			diff: block("(drop) ", "", 2),
			content: "a\nkeep keep\nz",
			fragment: { startLine: 2, endLine: 2 },
		},
		{
			name: "a file with CRLF line endings",
			file: "a\r\nstart old\r\nold end\r\nz\r\n",
			diff: block("old\nold", "new\nadded\nnew", 2),
			content: "a\r\nstart new\r\nadded\r\nnew end\r\nz\r\n",
			fragment: { startLine: 2, endLine: 4 },
		},
	])("replaces only the quoted part: $name", async ({ file, diff, content, fragment }) => {
		expect(await apply(file, diff)).toMatchObject({
			success: true,
			content,
			failParts: [],
			lineFragments: [{ blockIndex: 1, ...fragment }],
		})
	})

	it.each([
		{ name: "at its start", file: "max = 1;", search: "x = 1" },
		{ name: "at its end", file: "let x = 10", search: "x = 1" },
		{ name: "next to a Polish letter", file: "to jest żółw.", search: "żó" },
		{ name: "next to a combining accent", file: "to jest zo\u0301lw.", search: "zo" },
		{ name: "next to a letter outside the 16-bit range", file: "a \u{1D400}bc.", search: "bc" },
	])("does not match inside a word: $name", async ({ file, search }) => {
		const result = await apply(file, block(search, "y"))
		expect(result.success).toBe(false)
		expect(failedBlocks(result)).toEqual([
			{ blockIndex: 1, error: expect.stringContaining("No sufficiently similar match found") },
		])
	})

	it("skips the places inside a word when it looks for the only match", async () => {
		expect(await apply("max = 1;\nlet x = 1;", block("x = 1", "x = 2"))).toMatchObject({
			success: true,
			content: "max = 1;\nlet x = 2;",
		})
	})

	it.each([
		{
			name: "names the lines",
			file: "the cost, the cost.\nb\nPay the cost.",
			search: "the cost",
			error: "3 times in the file (at lines 1, 3)",
		},
		{ name: "counts overlapping places", file: "a --- b", search: "--", error: "2 times in the file (at lines 1)" },
	])("rejects a fragment that occurs several times: $name", async ({ file, search, error }) => {
		const result = await apply(file, block(search, "x"))
		expect(result.success).toBe(false)
		expect(failedBlocks(result)).toEqual([{ blockIndex: 1, error: expect.stringContaining(error) }])
	})

	it("lists only the first lines of a very frequent fragment", async () => {
		const result = await apply(Array(25).fill("- a b c").join("\n"), block("b", "x"))
		expect(failedBlocks(result)[0].error).toContain("(at lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 15 more)")
	})

	it("prefers a whole line over a part of another line", async () => {
		const result = await apply("see total here\ntotal\nz", block("total", "sum", 1))
		expect(result).toMatchObject({ success: true, content: "see total here\nsum\nz", lineFragments: [] })
	})

	it("still asks for a :start_line: when several whole lines match, even if one of them does verbatim", async () => {
		const strategy = new MultiSearchReplaceDiffStrategy(1.0, 0)
		const result = await strategy.applyDiff("  total\nb\nc\nd\n\ttotal", block("\ttotal", "\tsum", 3))
		expect(failedBlocks(result)[0].error).toContain("set :start_line: to the line")
	})

	describe("several blocks in one call", () => {
		// Two equal lines far apart: a wrong hint after the fragment's line shift would edit the wrong one.
		const file = ["Intro: old text, rest.", "same", "b", "c", "same", "Outro: last words here."].join("\n")

		it("applies them in file order and shifts later hints by the lines a fragment added", async () => {
			const result = await apply(
				file,
				block("last words", "final words", 6),
				block("same", "changed", 5),
				block("old text", "new\ntext\nof\nfour lines", 1),
			)
			expect(result).toMatchObject({
				success: true,
				content: "Intro: new\ntext\nof\nfour lines, rest.\nsame\nb\nc\nchanged\nOutro: final words here.",
				failParts: [],
				lineFragments: [
					{ blockIndex: 3, startLine: 1, endLine: 4 },
					{ blockIndex: 1, startLine: 9, endLine: 9 },
				],
			})
		})

		it("reports a fragment's line in the final file when a later block adds lines above it", async () => {
			// Without a :start_line: the fragment is applied first.
			const result = await apply(file, block("b", "b1\nb2", 3), block("last words", "final words"))
			expect(result).toMatchObject({
				success: true,
				lineFragments: [{ blockIndex: 2, startLine: 7, endLine: 7 }],
			})
		})

		it("applies two fragments of the same line", async () => {
			const result = await apply(file, block("Intro", "Start", 1), block("rest.", "end.", 1))
			expect(result).toMatchObject({
				success: true,
				content: file.replace("Intro", "Start").replace("rest", "end"),
			})
		})
	})
})
