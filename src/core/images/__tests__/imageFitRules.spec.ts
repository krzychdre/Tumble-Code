// npx vitest run core/images/__tests__/imageFitRules.spec.ts

import { combineImageLimits, fitSize } from "../imageFitRules"

describe("fitSize", () => {
	it.each([
		{ name: "within the limits", size: [800, 600], limits: { maxImageSide: 1568 }, expected: [800, 600] },
		{ name: "no limits", size: [2880, 2160], limits: {}, expected: [2880, 2160] },
		{ name: "limited by the side", size: [2880, 2160], limits: { maxImageSide: 1440 }, expected: [1440, 1080] },
		// sqrt(1_555_200 / 6_220_800) = 0.5
		{
			name: "limited by the area",
			size: [2880, 2160],
			limits: { maxImagePixels: 1_555_200 },
			expected: [1440, 1080],
		},
		{
			name: "the tighter of both",
			size: [4000, 1000],
			limits: { maxImageSide: 2000, maxImagePixels: 4_000_000 },
			expected: [2000, 500],
		},
		{ name: "never below one pixel", size: [10_000, 1], limits: { maxImageSide: 100 }, expected: [100, 1] },
	])("$name", ({ size: [width, height], limits, expected }) => {
		expect(fitSize(width, height, limits)).toEqual({ width: expected[0], height: expected[1] })
	})
})

describe("combineImageLimits", () => {
	it("takes the smallest value of each kind; a kind no source has stays absent", () => {
		expect(
			combineImageLimits(
				{ maxImageSide: 2576, maxImagePixels: 3_750_656 },
				{ maxImagePixels: 3_000_000 },
				{ maxImageBytes: 5 * 1024 * 1024 },
			),
		).toEqual({ maxImageSide: 2576, maxImagePixels: 3_000_000, maxImageBytes: 5 * 1024 * 1024 })
		expect(combineImageLimits({}, {})).toEqual({
			maxImageSide: undefined,
			maxImagePixels: undefined,
			maxImageBytes: undefined,
		})
	})
})
