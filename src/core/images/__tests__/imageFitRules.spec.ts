// npx vitest run core/images/__tests__/imageFitRules.spec.ts

import { fitSize } from "../imageFitRules"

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

describe("fitSize with a patch budget", () => {
	it("follows Anthropic's reference: Claude's A4 page", () => {
		expect(fitSize(1075, 1520, { maxImageSide: 1568, maxImagePatches: { size: 28, count: 1568 } })).toEqual({
			width: 924,
			height: 1307,
		})
	})

	it("stays within OpenAI's patch budget where scaling by area overshoots it", () => {
		const limits = { maxImagePatches: { size: 32, count: 30_000 } }
		// By area: sqrt(30_000 * 32 * 32 / (8000 * 5000)) gives 7010 x 4381, which is 220 x 137 = 30_140 patches.
		const { width, height } = fitSize(8000, 5000, limits)

		expect({ width, height }).toEqual({ width: 6976, height: 4360 })
		expect(Math.ceil(width / 32) * Math.ceil(height / 32)).toBe(29_866)
		// One pixel longer is over the budget: 219 x 137 patches.
		expect(fitSize(8000, 5000, { maxImagePatches: { size: 32, count: 30_002 } }).width).toBe(6976)
	})
})
