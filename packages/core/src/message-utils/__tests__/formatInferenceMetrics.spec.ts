import { formatInferenceMetrics } from "../formatInferenceMetrics.js"

describe("formatInferenceMetrics", () => {
	it("returns undefined for missing or empty info", () => {
		expect(formatInferenceMetrics(undefined)).toBeUndefined()
		expect(formatInferenceMetrics({})).toBeUndefined()
		expect(formatInferenceMetrics({ tokensIn: 0, tokensOut: 0, cacheReads: 0, durationMs: 0 })).toBeUndefined()
	})

	it("computes tok/s using decode time (durationMs - ttftMs) when available", () => {
		const result = formatInferenceMetrics({
			tokensIn: 1000,
			tokensOut: 126,
			cacheReads: 940,
			durationMs: 3600,
			ttftMs: 600,
		})

		expect(result).toEqual({
			label: "42 tok/s · 600ms · 94% cache",
			tooltip: "42 tok/s · TTFT 600ms · Total 3.6s · 1000 in / 126 out · Cache read 940 (94%)",
		})
	})

	it("falls back to total durationMs when ttftMs is undefined or >= durationMs", () => {
		expect(
			formatInferenceMetrics({
				tokensOut: 100,
				durationMs: 2000,
			}),
		).toEqual({
			label: "50 tok/s",
			tooltip: "50 tok/s · Total 2.0s · 100 out",
		})

		expect(
			formatInferenceMetrics({
				tokensOut: 10,
				durationMs: 500,
				ttftMs: 600,
			}),
		).toEqual({
			label: "20 tok/s · 600ms",
			tooltip: "20 tok/s · TTFT 600ms · Total 500ms · 10 out",
		})
	})

	it("falls back to total durationMs when decodeMs (durationMs - ttftMs) is below 50ms", () => {
		// Single-chunk / non-streaming turn: 100 tokens in 502ms with 500ms TTFT (2ms decode)
		// must NOT spike to 50,000 tok/s.
		expect(
			formatInferenceMetrics({
				tokensOut: 100,
				durationMs: 502,
				ttftMs: 500,
			}),
		).toEqual({
			label: "199 tok/s · 500ms",
			tooltip: "199 tok/s · TTFT 500ms · Total 502ms · 100 out",
		})

		// Exactly 49ms still falls back to total durationMs.
		expect(
			formatInferenceMetrics({
				tokensOut: 100,
				durationMs: 549,
				ttftMs: 500,
			}),
		).toEqual({
			label: "182 tok/s · 500ms",
			tooltip: "182 tok/s · TTFT 500ms · Total 549ms · 100 out",
		})

		// At 50ms, decodeMs is used.
		expect(
			formatInferenceMetrics({
				tokensOut: 10,
				durationMs: 550,
				ttftMs: 500,
			}),
		).toEqual({
			label: "200 tok/s · 500ms",
			tooltip: "200 tok/s · TTFT 500ms · Total 550ms · 10 out",
		})
	})

	it("omits tok/s when resulting decodeMs is below 10ms", () => {
		expect(formatInferenceMetrics({ tokensOut: 50, durationMs: 9 })).toBeUndefined()
		expect(formatInferenceMetrics({ tokensOut: 50, durationMs: 5, ttftMs: 3 })).toEqual({
			label: "3ms",
			tooltip: "TTFT 3ms · Total 5ms · 50 out",
		})
		expect(formatInferenceMetrics({ tokensOut: 10, durationMs: 10, ttftMs: 10 })).toEqual({
			label: "1000 tok/s · 10ms",
			tooltip: "1000 tok/s · TTFT 10ms · Total 10ms · 10 out",
		})
	})

	it("formats speeds below 10 tok/s with one decimal and >= 10 as rounded integers", () => {
		expect(formatInferenceMetrics({ tokensOut: 5, durationMs: 2000 })?.label).toBe("2.5 tok/s")
		expect(formatInferenceMetrics({ tokensOut: 19, durationMs: 2000 })?.label).toBe("9.5 tok/s")
		expect(formatInferenceMetrics({ tokensOut: 21, durationMs: 2000 })?.label).toBe("11 tok/s")
	})

	it("formats TTFT in ms below 1000ms and seconds at or above 1000ms", () => {
		expect(formatInferenceMetrics({ ttftMs: 0 })?.label).toBe("0ms")
		expect(formatInferenceMetrics({ ttftMs: 420 })?.label).toBe("420ms")
		expect(formatInferenceMetrics({ ttftMs: 999 })?.label).toBe("999ms")
		expect(formatInferenceMetrics({ ttftMs: 1000 })?.label).toBe("1.0s")
		expect(formatInferenceMetrics({ ttftMs: 2340 })?.label).toBe("2.3s")
	})

	it("ignores negative ttftMs", () => {
		expect(formatInferenceMetrics({ ttftMs: -5 })).toBeUndefined()
	})

	it("computes KV cache hit percentage and clamps it to 100%", () => {
		expect(formatInferenceMetrics({ tokensIn: 1000, cacheReads: 750 })).toEqual({
			label: "75% cache",
			tooltip: "1000 in · Cache read 750 (75%)",
		})

		expect(formatInferenceMetrics({ tokensIn: 1000, cacheReads: 1250 })).toEqual({
			label: "100% cache",
			tooltip: "1000 in · Cache read 1250 (100%)",
		})
	})

	it("omits zero/missing parts cleanly", () => {
		expect(formatInferenceMetrics({ tokensIn: 0, cacheReads: 500 })).toBeUndefined()
		expect(formatInferenceMetrics({ tokensIn: 1000, cacheReads: 0 })).toBeUndefined()
		expect(formatInferenceMetrics({ tokensOut: 0, durationMs: 1000 })).toBeUndefined()
		expect(formatInferenceMetrics({ tokensOut: 100, durationMs: 0 })).toBeUndefined()
	})

	it("omits duration from label when only durationMs and tokensIn are set", () => {
		expect(formatInferenceMetrics({ tokensIn: 500, durationMs: 1200 })).toBeUndefined()
	})
})
