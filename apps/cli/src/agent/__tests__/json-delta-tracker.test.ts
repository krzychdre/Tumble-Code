import { describe, expect, it } from "vitest"

import { JsonDeltaTracker } from "../json-delta-tracker.js"

describe("JsonDeltaTracker", () => {
	it("tracks append-only text deltas and ignores unchanged snapshots", () => {
		const tracker = new JsonDeltaTracker()

		expect(tracker.textDelta(1, undefined)).toBeNull()
		expect(tracker.textDelta(1, "")).toBeNull()
		expect(tracker.textDelta(1, "Hello")).toBe("Hello")
		expect(tracker.textDelta(1, "Hello")).toBeNull()
		expect(tracker.textDelta(1, "Hello world")).toBe(" world")
		// Non-extending rewrite falls back to the full snapshot.
		expect(tracker.textDelta(1, "Replaced")).toBe("Replaced")

		tracker.clearMessage(1)
		expect(tracker.textDelta(1, "Hello")).toBe("Hello")
	})

	it("extracts mid-string insertions for structured tool-use snapshots", () => {
		const tracker = new JsonDeltaTracker()

		expect(tracker.structuredDelta(2, undefined)).toBeNull()
		expect(tracker.structuredDelta(2, '{"content":""}')).toBe('{"content":""}')
		expect(tracker.structuredDelta(2, '{"content":""}')).toBeNull()
		expect(tracker.structuredDelta(2, '{"content":"abc"}')).toBe("abc")
		expect(tracker.structuredDelta(2, '{"content":"abcdef"}')).toBe("def")
		// Non-insertion rewrite falls back to the full snapshot.
		expect(tracker.structuredDelta(2, '{"other":1}')).toBe('{"other":1}')
	})

	it("tracks and clears command output deltas independently", () => {
		const tracker = new JsonDeltaTracker()

		expect(tracker.commandOutputDelta(10, "")).toBeNull()
		expect(tracker.commandOutputDelta(10, "line1\n")).toBe("line1\n")
		expect(tracker.commandOutputDelta(10, "line1\n")).toBeNull()
		expect(tracker.commandOutputDelta(10, "line1\nline2\n")).toBe("line2\n")

		tracker.clearCommandOutput(10)
		expect(tracker.commandOutputDelta(10, "line1\n")).toBe("line1\n")
	})

	it("clears all snapshot maps on reset", () => {
		const tracker = new JsonDeltaTracker()
		tracker.textDelta(1, "a")
		tracker.structuredDelta(2, '{"a":1}')
		tracker.commandOutputDelta(3, "out")

		tracker.reset()

		expect(tracker.textDelta(1, "a")).toBe("a")
		expect(tracker.structuredDelta(2, '{"a":1}')).toBe('{"a":1}')
		expect(tracker.commandOutputDelta(3, "out")).toBe("out")
	})
})
