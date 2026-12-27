import { describe, expect, it } from "vitest"

import { COMPACT_CONDENSE_THRESHOLD_PERCENT, resolveExecutionPolicy } from "../execution-policy.js"

describe("resolveExecutionPolicy", () => {
	it("returns the standard policy when compactProfile is absent or false", () => {
		for (const settings of [undefined, null, {}, { compactProfile: false }]) {
			expect(resolveExecutionPolicy(settings)).toEqual({
				isCompact: false,
				promptVariant: "standard",
				parallelToolCalls: true,
				toolResultMode: "spill-to-artifact",
				allowPruneBeforeCondense: true,
				condenseThresholdCeiling: undefined,
				enforceOutputTokenCap: false,
				checkpointNewTask: true,
			})
		}
	})

	it("returns the compact policy when compactProfile is true", () => {
		expect(resolveExecutionPolicy({ compactProfile: true })).toEqual({
			isCompact: true,
			promptVariant: "compact",
			parallelToolCalls: false,
			toolResultMode: "inline-cap",
			allowPruneBeforeCondense: false,
			condenseThresholdCeiling: COMPACT_CONDENSE_THRESHOLD_PERCENT,
			enforceOutputTokenCap: true,
			checkpointNewTask: false,
		})
	})

	it("returns frozen singleton objects", () => {
		const a = resolveExecutionPolicy(undefined)
		const b = resolveExecutionPolicy({ compactProfile: false })
		expect(a).toBe(b)
		expect(Object.isFrozen(a)).toBe(true)

		const c = resolveExecutionPolicy({ compactProfile: true })
		const d = resolveExecutionPolicy({ compactProfile: true })
		expect(c).toBe(d)
		expect(Object.isFrozen(c)).toBe(true)
	})
})
