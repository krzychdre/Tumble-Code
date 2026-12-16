// npx vitest run core/images/__tests__/scaleImage.spec.ts

import { Jimp, intToRGBA } from "jimp"

import { imageFileSize } from "@tumble-code/core"

import { scaleImage } from "../scaleImage"

const RED = 0xff0000ff
const BLUE = 0x0000ffff

async function encoded(mime: "image/png" | "image/jpeg" | "image/gif" | "image/bmp", width: number, height: number) {
	const image = new Jimp({ width, height, color: RED })
	return (await image.getBuffer(mime)).toString("base64")
}

/** Random pixels: PNG and JPEG cannot compress them much. The left `clearColumns` are transparent black. */
async function noisePng(width: number, height: number, clearColumns = 0): Promise<string> {
	const image = new Jimp({ width, height })
	image.scan(clearColumns, 0, width - clearColumns, height, (_x, _y, index) => {
		for (let i = 0; i < 3; i++) {
			image.bitmap.data[index + i] = Math.floor(Math.random() * 256)
		}
		image.bitmap.data[index + 3] = 255
	})
	return (await image.getBuffer("image/png")).toString("base64")
}

function header(base64: string) {
	return imageFileSize(Buffer.from(base64, "base64"))
}

describe("scaleImage", () => {
	it.each([
		{
			name: "a PNG scaled into the area",
			source: "image/png",
			limits: { maxImagePixels: 15_000 },
			out: "image/png",
			size: [150, 100],
		},
		{
			name: "a JPEG stays JPEG",
			source: "image/jpeg",
			limits: { maxImageSide: 150 },
			out: "image/jpeg",
			size: [150, 100],
		},
		{
			name: "a GIF becomes PNG",
			source: "image/gif",
			limits: { maxImageSide: 150 },
			out: "image/png",
			size: [150, 100],
		},
		{
			name: "a BMP becomes PNG at its own size",
			source: "image/bmp",
			limits: {},
			out: "image/png",
			size: [300, 200],
		},
	] as const)("$name", async ({ source, limits, out, size }) => {
		const result = await scaleImage({ data: await encoded(source, 300, 200), sourceMime: source, limits })

		expect(result).toMatchObject({ mime: out, width: size[0], height: size[1] })
		expect(header(result.data)).toEqual({ mime: out, width: size[0], height: size[1] })
	})

	it("encodes a PNG over the byte limit as JPEG, smaller until it fits", async () => {
		const maxImageBytes = 100_000
		const data = await noisePng(400, 400)
		expect(Buffer.from(data, "base64").length).toBeGreaterThan(maxImageBytes)

		const result = await scaleImage({ data, sourceMime: "image/png", limits: { maxImageBytes } })

		expect(result.mime).toBe("image/jpeg")
		expect(result.data.length).toBeLessThanOrEqual(maxImageBytes)
		expect(result.width).toBeLessThan(400)
		expect(result.width).toBe(result.height)
	})

	it("puts the transparent parts of a PNG on white when it becomes a JPEG", async () => {
		const data = await noisePng(400, 400, 100)

		const result = await scaleImage({ data, sourceMime: "image/png", limits: { maxImageBytes: 300_000 } })

		expect(result.mime).toBe("image/jpeg")
		const { r, g, b } = intToRGBA((await Jimp.read(Buffer.from(result.data, "base64"))).getPixelColor(10, 10))
		expect(Math.min(r, g, b)).toBeGreaterThan(240)
	})

	it("fails when not even one pixel fits the byte limit", async () => {
		const data = await encoded("image/png", 30, 20)

		await expect(scaleImage({ data, sourceMime: "image/png", limits: { maxImageBytes: 10 } })).rejects.toThrow(
			"not even a 1x1 image fits in 10 bytes",
		)
	})

	it("crops the region at full resolution when it fits the limits", async () => {
		const image = new Jimp({ width: 400, height: 300, color: RED })
		image.scan(100, 50, 50, 40, (_x, _y, index) => {
			image.bitmap.data.writeUInt32BE(BLUE, index)
		})
		const data = (await image.getBuffer("image/png")).toString("base64")

		const result = await scaleImage({
			data,
			sourceMime: "image/png",
			limits: { maxImageSide: 100 },
			region: { x: 100, y: 50, width: 50, height: 40 },
		})

		expect(result).toMatchObject({ mime: "image/png", width: 50, height: 40 })
		const cropped = await Jimp.read(Buffer.from(result.data, "base64"))
		expect(cropped.getPixelColor(0, 0)).toBe(BLUE)
		expect(cropped.getPixelColor(49, 39)).toBe(BLUE)
	})
})
