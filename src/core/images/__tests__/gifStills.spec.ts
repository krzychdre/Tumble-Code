// cd src && ./node_modules/.bin/vitest run core/images/__tests__/gifStills.spec.ts

import { describe, it, expect, vi, beforeEach } from "vitest"

const mockNumFrames = vi.fn(() => 0)
const mockWidth = { value: 1 }
const mockHeight = { value: 1 }
const mockFrameInfo = vi.fn()
const mockDecode = vi.fn()
vi.mock("omggif", () => ({
	GifReader: vi.fn(function (this: any) {
		this.width = mockWidth.value
		this.height = mockHeight.value
		this.numFrames = mockNumFrames
		this.frameInfo = mockFrameInfo
		this.decodeAndBlitFrameRGBA = mockDecode
	}),
}))

import { fitGif } from "../gifStills"

describe("fitGif", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockWidth.value = 1
		mockHeight.value = 1
	})

	it("refuses a 0-frame GIF cleanly instead of returning empty images", async () => {
		mockNumFrames.mockReturnValue(0)
		const result = await fitGif({
			data: Buffer.from("GIF89a").toString("base64"),
			header: { mime: "image/gif", width: 1, height: 1 },
			limits: {},
		})

		expect(result).toEqual({ refused: expect.stringContaining("no frames") })
	})

	it("refuses an animated GIF with out-of-bounds frame geometry", async () => {
		mockWidth.value = 10
		mockHeight.value = 10
		mockNumFrames.mockReturnValue(2)
		mockFrameInfo
			.mockReturnValueOnce({ x: 0, y: 0, width: 10, height: 10, disposal: 0 })
			.mockReturnValueOnce({ x: 8, y: 0, width: 5, height: 5, disposal: 0 })

		const result = await fitGif({
			data: Buffer.from("GIF89a").toString("base64"),
			header: { mime: "image/gif", width: 10, height: 10 },
			limits: {},
		})

		expect(result).toEqual({ refused: expect.stringContaining("too large") })
		expect(mockDecode).not.toHaveBeenCalled()
	})

	it("restores only the dirty rectangle for disposal=3 without slicing the full canvas per frame", async () => {
		mockWidth.value = 4
		mockHeight.value = 4
		mockNumFrames.mockReturnValue(3)
		const frames = [
			{ x: 0, y: 0, width: 4, height: 4, disposal: 0 },
			{ x: 1, y: 1, width: 1, height: 1, disposal: 3 },
			{ x: 0, y: 0, width: 1, height: 1, disposal: 0 },
		]
		mockFrameInfo.mockImplementation((i: number) => frames[i])
		mockDecode.mockImplementation((i: number, buf: Uint8Array) => {
			if (i === 0) {
				// Fill entire canvas with opaque red
				for (let p = 0; p < buf.length; p += 4) {
					buf[p] = 255
					buf[p + 1] = 0
					buf[p + 2] = 0
					buf[p + 3] = 255
				}
			} else if (i === 1) {
				// Paint (1,1) green — must be restored to red after disposal=3
				const idx = (1 * 4 + 1) * 4
				buf[idx] = 0
				buf[idx + 1] = 255
				buf[idx + 2] = 0
				buf[idx + 3] = 255
			} else if (i === 2) {
				// Verify (1,1) was restored to red before frame 2 renders
				const idx = (1 * 4 + 1) * 4
				expect(Array.from(buf.subarray(idx, idx + 4))).toEqual([255, 0, 0, 255])
			}
		})

		const sliceSpy = vi.spyOn(Uint8Array.prototype, "slice")
		const result = await fitGif({
			data: Buffer.from("GIF89a").toString("base64"),
			header: { mime: "image/gif", width: 4, height: 4 },
			limits: {},
		})

		expect("images" in result).toBe(true)
		expect(sliceSpy).not.toHaveBeenCalled()
		sliceSpy.mockRestore()
	})
})
