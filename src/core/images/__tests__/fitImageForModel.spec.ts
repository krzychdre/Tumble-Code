// npx vitest run core/images/__tests__/fitImageForModel.spec.ts

import { Jimp } from "jimp"

import { fitImageForModel } from "../fitImageForModel"
import { runFitImageWorker } from "../fitImagePool"
import { buildGif, RED, threeFrameGif } from "../../tools/helpers/__tests__/gifFixture"

// __mocks__/fitImagePool.ts runs the worker's functions inline.
vi.mock("../fitImagePool")
const worker = vi.mocked(runFitImageWorker)

beforeEach(() => {
	worker.mockReset()
})

/** A PNG signature and IHDR stating `width` x `height`, with no pixels: enough for every path that does not decode. */
function pngHeader(width: number, height: number): string {
	const bytes = Buffer.alloc(33)
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
	bytes.write("IHDR", 12)
	bytes.writeUInt32BE(width, 16)
	bytes.writeUInt32BE(height, 20)
	return bytes.toString("base64")
}

async function redImage(mime: "image/jpeg" | "image/bmp" | "image/png", width: number, height: number) {
	return (await new Jimp({ width, height, color: 0xff0000ff }).getBuffer(mime)).toString("base64")
}

describe("fitImageForModel", () => {
	it("sends a JPEG unchanged as image/jpeg, whatever it was called", async () => {
		const data = await redImage("image/jpeg", 40, 30)

		expect(await fitImageForModel(data, { maxImageSide: 100 })).toEqual({
			images: [{ mime: "image/jpeg", data, width: 40, height: 30 }],
			source: { width: 40, height: 30 },
			region: undefined,
		})
		expect(worker).not.toHaveBeenCalled()
	})

	it("does not scale without a known limit", async () => {
		const data = pngHeader(8000, 6000)

		expect(await fitImageForModel(data, {})).toMatchObject({ images: [{ mime: "image/png", data, width: 8000 }] })
		expect(worker).not.toHaveBeenCalled()
	})

	it("scales an image over a limit in the worker", async () => {
		const result = await fitImageForModel(await redImage("image/png", 300, 200), { maxImageSide: 150 })

		expect(result).toMatchObject({
			images: [{ mime: "image/png", width: 150, height: 100 }],
			source: { width: 300, height: 200 },
		})
	})

	it("scales an image over the byte limit, counted as base64", async () => {
		const data = await redImage("image/png", 300, 200)
		// The file's own bytes fit; as base64 they do not.
		const maxImageBytes = Buffer.from(data, "base64").length
		worker.mockResolvedValue({ mime: "image/jpeg", data: "", width: 1, height: 1 })

		await fitImageForModel(data, { maxImageBytes })

		expect(worker).toHaveBeenCalledWith(expect.objectContaining({ limits: { maxImageBytes } }))
	})

	it("turns a BMP within the limits into a PNG", async () => {
		expect(await fitImageForModel(await redImage("image/bmp", 30, 20), {})).toMatchObject({
			images: [{ mime: "image/png", width: 30, height: 20 }],
		})
	})

	it("clamps a region that reaches past the image", async () => {
		const result = await fitImageForModel(
			await redImage("image/png", 300, 200),
			{},
			{
				x: 250,
				y: -10,
				width: 100,
				height: 60,
			},
		)

		expect(result).toMatchObject({
			images: [{ width: 50, height: 50 }],
			region: { x: 250, y: 0, width: 50, height: 50 },
		})
	})

	it.each([
		{
			name: "random bytes",
			data: Buffer.from("not an image, just some text").toString("base64"),
			reason: "not a PNG, JPEG, GIF, WebP or BMP",
		},
		{
			name: "a 20000 x 20000 header",
			data: pngHeader(20_000, 20_000),
			reason: "20000x20000 pixels, more than the 50 megapixels",
		},
	])("refuses $name before the worker", async ({ data, reason }) => {
		const result = await fitImageForModel(data, { maxImageSide: 1000 })

		expect(result).toEqual({ refused: expect.stringContaining(reason) })
		expect(worker).not.toHaveBeenCalled()
	})

	it("refuses an empty region, naming the image size", async () => {
		const result = await fitImageForModel(pngHeader(300, 200), {}, { x: 400, y: 0, width: 10, height: 10 })

		expect(result).toEqual({ refused: expect.stringContaining("inside the 300x200 image") })
	})

	describe("a WebP, which cannot be decoded here", () => {
		/** A lossless WebP header of 2000 x 1000 pixels. */
		const webp = Buffer.alloc(30)
		webp.write("RIFF", 0)
		webp.write("WEBPVP8L", 8)
		webp.writeUInt32LE(1999 | (999 << 14), 21)
		const data = webp.toString("base64")

		it("goes out unchanged over a size limit: the provider scales it down itself", async () => {
			expect(await fitImageForModel(data, { maxImageSide: 1000, maxImageBytes: 1000 })).toMatchObject({
				images: [{ mime: "image/webp", data, width: 2000 }],
			})
		})

		it.each([
			{ name: "over the byte limit", limits: { maxImageBytes: 39 }, region: undefined, reason: "over the limit" },
			{
				name: "with a region",
				limits: {},
				region: { x: 0, y: 0, width: 10, height: 10 },
				reason: "cannot be cropped to image_region",
			},
		])("is refused $name", async ({ limits, region, reason }) => {
			expect(await fitImageForModel(data, limits, region)).toEqual({ refused: expect.stringContaining(reason) })
			expect(worker).not.toHaveBeenCalled()
		})
	})

	it.each([
		{ name: "a still GIF", gif: buildGif([{ x: 0, y: 0, width: 2, height: 2, color: RED }]), stills: 1 },
		{ name: "an animated GIF", gif: threeFrameGif(), stills: 2 },
	])("crops $name to the region in the worker", async ({ gif, stills }) => {
		const result = await fitImageForModel(gif.toString("base64"), {}, { x: 1, y: 0, width: 1, height: 1 })

		expect(result).toMatchObject({
			images: Array(stills).fill({ mime: "image/png", width: 1, height: 1 }),
			source: { width: 2, height: 2 },
			region: { x: 1, y: 0, width: 1, height: 1 },
		})
	})

	it("throws a failure of the worker: it says nothing about the image", async () => {
		worker.mockRejectedValue(new Error("Workerpool Worker terminated Unexpectedly"))

		await expect(fitImageForModel(pngHeader(3000, 2000), { maxImageSide: 1000 })).rejects.toThrow(
			"Workerpool Worker terminated Unexpectedly",
		)
	})
})
