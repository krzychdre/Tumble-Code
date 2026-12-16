import { imageFileSize } from "../imageHeader.js"

describe("imageFileSize", () => {
	it("reads a PNG header", () => {
		const png = new Uint8Array(24)
		png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
		png.set(Buffer.from("IHDR"), 12)
		new DataView(png.buffer).setUint32(16, 7)
		new DataView(png.buffer).setUint32(20, 9)
		expect(imageFileSize(png)).toEqual({ mime: "image/png", width: 7, height: 9 })
	})

	it("reads a GIF header", () => {
		const gif = Uint8Array.from([...Buffer.from("GIF89a"), 0x2c, 0x01, 0x90, 0x00])
		expect(imageFileSize(gif)).toEqual({ mime: "image/gif", width: 300, height: 144 })
	})

	it("reads a BMP header, a top-down one (negative height) too", () => {
		const bmp = new Uint8Array(54)
		bmp.set(Buffer.from("BM"), 0)
		new DataView(bmp.buffer).setInt32(18, 640, true)
		new DataView(bmp.buffer).setInt32(22, -480, true)
		expect(imageFileSize(bmp)).toEqual({ mime: "image/bmp", width: 640, height: 480 })
	})

	it("reads a JPEG start-of-frame after other segments", () => {
		const jpeg = Uint8Array.from([
			0xff, 0xd8,
			// APP0 segment, length 4 (two bytes of payload)
			0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
			// SOF0: length, precision, height 480, width 640
			0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03,
		])
		expect(imageFileSize(jpeg)).toEqual({ mime: "image/jpeg", width: 640, height: 480 })
	})

	it("reads a lossless WebP header", () => {
		const bytes = new Uint8Array(30)
		bytes.set(Buffer.from("RIFF"), 0)
		bytes.set(Buffer.from("WEBPVP8L"), 8)
		// 14 bits width-1, then 14 bits height-1: 100 x 50.
		new DataView(bytes.buffer).setUint32(21, 99 | (49 << 14), true)
		expect(imageFileSize(bytes)).toEqual({ mime: "image/webp", width: 100, height: 50 })
	})

	it("returns undefined for anything else", () => {
		expect(imageFileSize(Buffer.from("not an image at all, just text"))).toBeUndefined()
	})
})
