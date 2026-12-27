import { describe, expect, it } from "vitest"

import { DEFAULT_LINE_LIMIT } from "../../../prompts/tools/native-tools/read_file"
import { legacyEntryToInternal, positiveOrUnset, readSlicesWithin, startsInsideLine } from "../readFileFormat"

describe("readFileFormat", () => {
	it("treats values below 1 as unset and floors positive numbers", () => {
		expect(positiveOrUnset(undefined)).toBeUndefined()
		expect(positiveOrUnset(0)).toBeUndefined()
		expect(positiveOrUnset(-5)).toBeUndefined()
		expect(positiveOrUnset(3.9)).toBe(3)
	})

	it("detects char offsets that start inside a line", () => {
		expect(startsInsideLine(undefined)).toBe(false)
		expect(startsInsideLine(0)).toBe(false)
		expect(startsInsideLine(1)).toBe(false)
		expect(startsInsideLine(2)).toBe(true)
	})

	it("reads multiple slices while decrementing the remaining character budget", () => {
		const seen: number[] = []
		const output = readSlicesWithin(
			20,
			[
				{ offset: 1, limit: 2 },
				{ offset: 5, limit: 2 },
			],
			(slice, charsLeft) => {
				seen.push(charsLeft)
				return `${slice.offset}:${slice.limit}`
			},
		)
		expect(output).toBe("1:2\n\n5:2")
		expect(seen).toEqual([20, 17])
	})

	it("converts legacy lineRanges to bounded 1-based slices", () => {
		expect(legacyEntryToInternal({ path: "a.ts" })).toEqual({ path: "a.ts" })
		expect(
			legacyEntryToInternal({
				path: "a.ts",
				lineRanges: [
					{ start: 0, end: 5 },
					{ start: 10, end: 10 + DEFAULT_LINE_LIMIT + 500 },
				],
			}),
		).toEqual({
			path: "a.ts",
			slices: [
				{ offset: 1, limit: 5 },
				{ offset: 10, limit: DEFAULT_LINE_LIMIT },
			],
		})
	})
})
