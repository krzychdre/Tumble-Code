// npx vitest run core/tools/helpers/__tests__/imageHelpers.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { decode as decodePng } from "fast-png"
import { describe, it, expect, beforeEach, afterEach } from "vitest"

import { readImageForModel, validateImageForProcessing } from "../imageHelpers"
import { buildGif, hugePictureGif, hugeSecondFrameGif, RED, threeFrameGif } from "./gifFixture"

describe("validateImageForProcessing", () => {
	describe("when the model does not support images", () => {
		// A nonexistent path proves the unsupported-model check runs before any
		// filesystem access: fs.stat would reject if it were reached.
		const NONEXISTENT_PATH = "/nonexistent/screenshot.png"

		it("rejects the image without touching the filesystem", async () => {
			const result = await validateImageForProcessing(NONEXISTENT_PATH, false, 5, 20, 0)

			expect(result.isValid).toBe(false)
			expect(result.reason).toBe("unsupported_model")
		})

		it("names the image-capable mode and its model, so the model need not guess", async () => {
			const result = await validateImageForProcessing(NONEXISTENT_PATH, false, 5, 20, 0, [
				{ slug: "vision", modelId: "qwen3.6-35b" },
			])

			expect(result.notice).toContain("Delegate it with the new_task tool to mode `vision` (runs on qwen3.6-35b)")
			expect(result.notice).toContain("Include the image path and your question")
			expect(result.notice).toContain("Do not delegate the image to any other mode")
			expect(result.notice).not.toContain("Do NOT delegate")
		})

		it("lists every image-capable mode when there are several", async () => {
			const result = await validateImageForProcessing(NONEXISTENT_PATH, false, 5, 20, 0, [
				{ slug: "vision", modelId: "qwen3.6-35b" },
				{ slug: "designer", modelId: "" },
			])

			expect(result.notice).toContain(
				"to one of these modes: `vision` (runs on qwen3.6-35b), `designer`. Include the image path",
			)
		})

		it.each([
			["no list is passed", undefined],
			["the list is empty", []],
		])("forbids delegation when no other mode can see images (%s)", async (_label, modes) => {
			const result = await validateImageForProcessing(NONEXISTENT_PATH, false, 5, 20, 0, modes)

			// The incident: "If a vision-capable mode is available, delegate" made a
			// text-only model delegate to Ask, which delegated again, ~90 times.
			expect(result.notice).toContain("No other mode in this setup runs on a model that can see images")
			expect(result.notice).toContain("Do NOT delegate this image with the new_task tool")
			expect(result.notice).toContain('do not ask anyone to "use vision capabilities"')
			expect(result.notice).toContain("tell the user that the image could not be viewed")
			expect(result.notice).toContain("pinning a vision-capable API profile to a mode")
			expect(result.notice).not.toContain("Delegate it with")
		})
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
			bytes: Buffer.concat([Buffer.from("ffd8ffe0", "hex"), Buffer.alloc(16)]),
			mime: "image/jpeg",
		},
		{
			name: "photo.png",
			bytes: Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 "), Buffer.alloc(16)]),
			mime: "image/webp",
		},
		{ name: "logo.svg", bytes: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), mime: "image/svg+xml" },
		{ name: "still.gif", bytes: buildGif([{ x: 0, y: 0, width: 2, height: 2, color: RED }]), mime: "image/gif" },
		// A GIF the decoder cannot parse goes out as it is, as before frames were taken.
		{ name: "odd.gif", bytes: Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(16, 0x55)]), mime: "image/gif" },
	])("sends $name as $mime, bytes unchanged", async ({ name, bytes, mime }) => {
		const image = await readImageForModel(await write(name, bytes))

		expect(image).toEqual({ dataUrls: [`data:${mime};base64,${bytes.toString("base64")}`] })
	})

	it.each([
		{
			name: "page.png",
			bytes: Buffer.from("<!DOCTYPE html><html></html>"),
			error: "page.png is not a PNG, JPEG, GIF or WebP image (its bytes match none of them)",
		},
		// Its declared size would mean gigabytes of pixels on the extension host's thread.
		{
			name: "anim.gif",
			bytes: hugePictureGif(),
			error: "anim.gif is an animated GIF too large to turn into still images",
		},
	])("refuses $name", async ({ name, bytes, error }) => {
		await expect(readImageForModel(await write(name, bytes))).rejects.toThrow(error)
	})

	it.each([
		{ disposal: 1, kept: "keeps", bottomLeft: green },
		{ disposal: 2, kept: "clears", bottomLeft: clear },
		{ disposal: 3, kept: "restores what was under", bottomLeft: red },
	])(
		"sends an animated GIF as its first and last frames; disposal $disposal $kept a frame",
		async ({ disposal, bottomLeft }) => {
			const image = await readImageForModel(await write("anim.gif", threeFrameGif(disposal)))

			expect(image.animatedFrames).toBe(3)
			const [first, last] = image.dataUrls.map(pixels)
			expect(image.dataUrls).toHaveLength(2)
			expect(first).toEqual([red, red, red, red])
			expect(last).toEqual([blue, red, bottomLeft, red])
		},
	)

	it("sends only the first frame when composing the last would draw too much", async () => {
		const image = await readImageForModel(await write("anim.gif", hugeSecondFrameGif()))

		expect(image.animatedFrames).toBe(3)
		expect(image.dataUrls.map(pixels)).toEqual([[red, red, red, red]])
	})
})
