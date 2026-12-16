// npx vitest run core/tools/helpers/__tests__/imageHelpers.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { decode as decodePng } from "fast-png"
import { Jimp } from "jimp"

import { runFitImageWorker } from "../../../images/fitImagePool"
import { scaleImage } from "../../../images/scaleImage"
import { type ImageCapableMode, imageNotice, readImageForModel, unsupportedImageNotice } from "../imageHelpers"
import { buildGif, hugePictureGif, hugeSecondFrameGif, RED, threeFrameGif } from "./gifFixture"

// The English notices as the model reads them (i18next loads no locales under test).
vi.mock("../../../../i18n", async () => {
	const tools = (await import("../../../../i18n/locales/en/tools.json")).default as Record<string, any>
	return {
		t: (key: string, values: Record<string, unknown> = {}) =>
			(
				key
					.replace("tools:", "")
					.split(".")
					.reduce((node, part) => node[part], tools) as unknown as string
			).replace(/\{\{(\w+)\}\}/g, (_, name) => String(values[name])),
	}
})

// vitest's __dirname is the source folder, where no built worker exists: run the worker's function inline.
vi.mock("../../../images/fitImagePool", () => ({ runFitImageWorker: vi.fn() }))
vi.mocked(runFitImageWorker).mockImplementation(scaleImage)

describe("unsupportedImageNotice", () => {
	it("names the image-capable mode and its model, so the model need not guess", () => {
		const notice = unsupportedImageNotice([{ slug: "vision", modelId: "qwen3.6-35b" }])

		expect(notice).toContain("Delegate it with the new_task tool to mode `vision` (runs on qwen3.6-35b)")
		expect(notice).toContain("Include the image path and your question")
		expect(notice).toContain("Do not delegate the image to any other mode")
		expect(notice).not.toContain("Do NOT delegate")
	})

	it("lists every image-capable mode when there are several", () => {
		const notice = unsupportedImageNotice([
			{ slug: "vision", modelId: "qwen3.6-35b" },
			{ slug: "designer", modelId: "" },
		])

		expect(notice).toContain(
			"to one of these modes: `vision` (runs on qwen3.6-35b), `designer`. Include the image path",
		)
	})

	it("forbids delegation when no other mode can see images", () => {
		const modes: ImageCapableMode[] = []
		const notice = unsupportedImageNotice(modes)

		// The incident: "If a vision-capable mode is available, delegate" made a
		// text-only model delegate to Ask, which delegated again, ~90 times.
		expect(notice).toContain("No other mode in this setup runs on a model that can see images")
		expect(notice).toContain("Do NOT delegate this image with the new_task tool")
		expect(notice).toContain('do not ask anyone to "use vision capabilities"')
		expect(notice).toContain("tell the user that the image could not be viewed")
		expect(notice).toContain("pinning a vision-capable API profile to a mode")
		expect(notice).not.toContain("Delegate it with")
	})
})

describe("readImageForModel", () => {
	let dir: string

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "image-for-model-"))
	})

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true })
	})

	async function write(name: string, bytes: Buffer): Promise<string> {
		const filePath = path.join(dir, name)
		await fs.writeFile(filePath, bytes)
		return filePath
	}

	/** RGBA of every pixel of a PNG data URL, row by row. */
	function pixels(dataUrl: string): number[][] {
		const [header, base64] = dataUrl.split(",")
		expect(header).toBe("data:image/png;base64")
		const { data } = decodePng(Buffer.from(base64, "base64"))
		return Array.from({ length: data.length / 4 }, (_, i) => Array.from(data.slice(i * 4, i * 4 + 4)))
	}

	const red = [255, 0, 0, 255]
	const green = [0, 255, 0, 255]
	const blue = [0, 0, 255, 255]
	const clear = [0, 0, 0, 0]

	it.each([
		// The incident: a downloaded ".png" that is a JPEG, which the provider rejected as PNG.
		{
			name: "photo.png",
			bytes: Buffer.from("ffd8ffe000040000ffc000110801e00280030000", "hex"),
			mime: "image/jpeg",
		},
		{
			name: "photo.png",
			bytes: Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8L\0\0\0\0\0"), Buffer.alloc(16)]),
			mime: "image/webp",
		},
		{ name: "still.gif", bytes: buildGif([{ x: 0, y: 0, width: 2, height: 2, color: RED }]), mime: "image/gif" },
		// A GIF the decoder cannot parse goes out as it is, as before frames were taken.
		{
			name: "odd.gif",
			bytes: Buffer.concat([Buffer.from("GIF89a"), Buffer.from([2, 0, 2, 0]), Buffer.alloc(12, 0x55)]),
			mime: "image/gif",
		},
	])("sends $name as $mime, bytes unchanged", async ({ name, bytes, mime }) => {
		const image = await readImageForModel(await write(name, bytes), { maxImageSide: 100_000 })

		expect(image).toMatchObject({ dataUrls: [`data:${mime};base64,${bytes.toString("base64")}`] })
	})

	it("scales a large image to the limits and says from what to what", async () => {
		const png = await new Jimp({ width: 3000, height: 2000, color: 0xff0000ff }).getBuffer("image/png")

		const image = await readImageForModel(await write("big.png", png), { maxImageSide: 1500 })

		expect(image).toMatchObject({ source: { width: 3000, height: 2000 }, sent: { width: 1500, height: 1000 } })
		if ("refused" in image) throw new Error(image.refused)
		expect(imageNotice(image)).toMatch(
			/^Image file \(\d+(\.\d+)? kB, 3000x2000\)\. Scaled from 3000x2000 to 1500x1000 to fit the model's image limits\.$/,
		)
	})

	it.each([
		{
			name: "page.png",
			bytes: Buffer.from("<!DOCTYPE html><html></html>"),
			refused: "its bytes are not a PNG, JPEG, GIF, WebP or BMP image",
		},
		{
			name: "logo.svg",
			bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
			refused: "TIFF, AVIF, ICO and SVG cannot be sent",
		},
		// Its declared size would mean gigabytes of pixels on the extension host's thread.
		{ name: "anim.gif", bytes: hugePictureGif(), refused: "it is 65535x65535 pixels, more than the 50 megapixels" },
		{
			name: "anim.gif",
			bytes: gifOfSize(6000, 5000),
			refused: "it is an animated GIF too large to turn into still images",
		},
	])("refuses $name: $refused", async ({ name, bytes, refused }) => {
		expect(await readImageForModel(await write(name, bytes), {})).toEqual({
			refused: expect.stringContaining(refused),
		})
	})

	it("refuses the image, naming the cause, when scaling it fails", async () => {
		vi.mocked(runFitImageWorker).mockRejectedValueOnce(new Error("Workerpool Worker terminated Unexpectedly"))
		const png = await new Jimp({ width: 300, height: 200, color: 0xff0000ff }).getBuffer("image/png")

		expect(await readImageForModel(await write("big.png", png), { maxImageSide: 100 })).toEqual({
			refused: "scaling it failed: Workerpool Worker terminated Unexpectedly",
		})
	})

	it("refuses a file over 50 MB without reading it, its size written once", async () => {
		const filePath = path.join(dir, "huge.png")
		await fs.writeFile(filePath, "")
		await fs.truncate(filePath, 51 * 1024 * 1024)

		expect(await readImageForModel(filePath, {})).toEqual({
			refused: "Image file is too large (53.5 MB). The maximum allowed size is 50 MB.",
		})
	})

	it.each([
		{ disposal: 1, kept: "keeps", bottomLeft: green },
		{ disposal: 2, kept: "clears", bottomLeft: clear },
		{ disposal: 3, kept: "restores what was under", bottomLeft: red },
	])(
		"sends an animated GIF as its first and last frames; disposal $disposal $kept a frame",
		async ({ disposal, bottomLeft }) => {
			const image = await readImageForModel(await write("anim.gif", threeFrameGif(disposal)), {})
			if ("refused" in image) throw new Error(image.refused)

			expect(image.animatedFrames).toBe(3)
			const [first, last] = image.dataUrls.map(pixels)
			expect(image.dataUrls).toHaveLength(2)
			expect(first).toEqual([red, red, red, red])
			expect(last).toEqual([blue, red, bottomLeft, red])
			expect(imageNotice(image)).toContain(
				"An animated GIF with 3 frames: the first image attached is its first frame",
			)
		},
	)

	it("sends only the first frame when composing the last would draw too much", async () => {
		const image = await readImageForModel(await write("anim.gif", hugeSecondFrameGif()), {})
		if ("refused" in image) throw new Error(image.refused)

		expect(image.animatedFrames).toBe(3)
		expect(image.dataUrls.map(pixels)).toEqual([[red, red, red, red]])
	})
})

/** threeFrameGif whose picture claims `width` x `height`: within the 50 megapixels, over what GIF stills draw. */
function gifOfSize(width: number, height: number): Buffer {
	const gif = Buffer.from(threeFrameGif())
	gif.writeUInt16LE(width, 6)
	gif.writeUInt16LE(height, 8)
	return gif
}
