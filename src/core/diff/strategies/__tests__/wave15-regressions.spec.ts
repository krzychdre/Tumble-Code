import { describe, it, expect, vi } from "vitest"

import { MultiSearchReplaceDiffStrategy } from "../multi-search-replace"
import * as matching from "../multi-search-replace-matching"

describe("wave 1.5 diff regressions", () => {
	it("reindentReplacement preserves blank lines, trailing whitespace, and handles tabs vs spaces safely", () => {
		expect(
			matching.reindentReplacement(
				["\tconst a = 1"],
				["    const a = 1"],
				["    const a = 2  ", "", "        const b = 3 "],
			),
		).toEqual(["\tconst a = 2  ", "", "\t\tconst b = 3 "])

		expect(matching.reindentReplacement(["        x"], ["    x"], ["    y  ", "   ", "      z"])).toEqual([
			"        y  ",
			"",
			"          z",
		])
	})

	it("findExactMatches does not drop empty lines when matching", () => {
		expect(matching.findExactMatches(["foo", "", "bar"], "foo\nbar\n")).toEqual([])
		expect(matching.findExactMatches(["foo", "", "bar"], "foo\n\nbar")).toEqual([0])
	})

	it("formatNoMatchError renders full content when startLine is 0", () => {
		const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`)
		const msg = matching.formatNoMatchError({
			resultLines: lines,
			startLine: 0,
			endLine: 0,
			bufferLines: 1,
			searchChunk: "missing",
			bestMatchContent: "",
			matchIndex: -1,
			bestMatchScore: 0,
			fuzzyThreshold: 1,
			wholeFileMatches: [],
		})
		expect(msg).toContain("10 | line 10")
	})

	it("applies reindentReplacement on line-start fragment replacements", async () => {
		const strategy = new MultiSearchReplaceDiffStrategy()
		const file = "    alpha();\n    beta();\n"
		const diff = "<<<<<<< SEARCH\n    alpha()\n=======\n    alpha1()\n        alpha2()\n>>>>>>> REPLACE"
		const res = await strategy.applyDiff(file, diff)
		expect(res.success).toBe(true)
		if (res.success) {
			expect(res.content).toBe("    alpha1()\n        alpha2();\n    beta();\n")
		}
	})

	it("skips duplicate fuzzySearch when aggressiveSearchContent equals searchContent", async () => {
		const spy = vi.spyOn(matching, "fuzzySearch")
		const strategy = new MultiSearchReplaceDiffStrategy()
		await strategy.applyDiff("alpha\nbeta\ngamma", "<<<<<<< SEARCH\nmissing_line\n=======\nnew\n>>>>>>> REPLACE")
		expect(spy).toHaveBeenCalledTimes(1)
		spy.mockRestore()
	})
})
