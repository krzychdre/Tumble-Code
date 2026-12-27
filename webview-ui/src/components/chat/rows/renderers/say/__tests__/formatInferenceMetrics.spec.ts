import { describe, expect, it } from "vitest"

import { formatInferenceMetrics } from "../formatInferenceMetrics"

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
