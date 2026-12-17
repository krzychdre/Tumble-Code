// npx vitest run src/__tests__/experiments.spec.ts

import { type ExperimentId, EXPERIMENT_IDS, experiments as Experiments } from "../experiment.js"

describe("experiments", () => {
	describe("isEnabled", () => {
		it("returns false when experiment is not enabled", () => {
			const experiments: Record<ExperimentId, boolean> = {
				customTools: false,
				deferredTools: false,
			}
			expect(Experiments.isEnabled(experiments, EXPERIMENT_IDS.CUSTOM_TOOLS)).toBe(false)
		})

		it("returns true when experiment is enabled", () => {
			const experiments: Record<ExperimentId, boolean> = {
				customTools: true,
				deferredTools: false,
			}
			expect(Experiments.isEnabled(experiments, EXPERIMENT_IDS.CUSTOM_TOOLS)).toBe(true)
		})

		it("returns false when experiment is not present", () => {
			const experiments: Record<ExperimentId, boolean> = {
				customTools: false,
				deferredTools: false,
			}
			expect(Experiments.isEnabled(experiments, EXPERIMENT_IDS.CUSTOM_TOOLS)).toBe(false)
		})
	})
})
