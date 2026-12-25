// cd src && ./node_modules/.bin/vitest run core/images/__tests__/gifStills.spec.ts

import { describe, it, expect, vi } from "vitest"

const mockNumFrames = vi.fn(() => 0)
vi.mock("omggif", () => ({
	GifReader: vi.fn(function (this: any) {
		this.width = 1
		this.height = 1
		this.numFrames = mockNumFrames
		this.frameInfo = vi.fn()
		this.decodeAndBlitFrameRGBA = vi.fn()
	}),
}))

import { fitGif } from "../gifStills"

describe("fitGif", () => {
	it("refuses a 0-frame GIF cleanly instead of returning empty images", async () => {
		mockNumFrames.mockReturnValue(0)
		const result = await fitGif({
			data: Buffer.from("GIF89a").toString("base64"),
			header: { mime: "image/gif", width: 1, height: 1 },
			limits: {},
		})

		expect(result).toEqual({ refused: expect.stringContaining("no frames") })
	})
})
