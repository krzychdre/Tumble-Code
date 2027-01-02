import { highlightFzfMatch } from "../highlight"

// The result goes into dangerouslySetInnerHTML (history TaskItem), so the task text must come back escaped.
describe("highlightFzfMatch", () => {
	it.each([
		["no match positions", [], "&lt;b&gt;a&lt;/b&gt;"],
		["a match position", [3], '&lt;b&gt;<span class="hl">a</span>&lt;/b&gt;'],
	])("escapes the text with %s", (_name, positions, expected) => {
		expect(highlightFzfMatch("<b>a</b>", positions, "hl")).toBe(expected)
	})

	it("does not mutate input, deduplicates, and ignores out-of-bounds or non-integer positions", () => {
		const positions = [3, -1, 1, 1, 99, 1.5, NaN]
		const snapshot = [...positions]

		expect(highlightFzfMatch("abcd", positions, "hl")).toBe('a<span class="hl">b</span>c<span class="hl">d</span>')
		expect(positions).toEqual(snapshot)
	})

	it("escapes highlightClassName to prevent attribute injection", () => {
		expect(highlightFzfMatch("ab", [0], 'hl" onclick="x')).toBe('<span class="hl&quot; onclick=&quot;x">a</span>b')
	})
})
