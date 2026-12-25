// npx vitest run core/images/__tests__/imageLimits.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import type { ModelInfo, ProviderSettings } from "@tumble-code/types"

import {
	LEARNED_IMAGE_LIMIT_TTL_MS,
	imageLimitsForModel,
	learnFromImageRefusal,
	loadLearnedImageLimits,
	maxImagesForModel,
	modelSeesImages,
} from "../imageLimits"

vi.mock("../../../utils/storage", () => ({ getCacheDirectoryPath: async (dir: string) => dir }))

const VISION: ModelInfo = { contextWindow: 100_000, supportsPromptCache: false, supportsImages: true }
const ENCODER_CACHE_TEXT =
	"400 image item with 3888 embedding tokens, which exceeds the pre-allocated encoder cache size 2704"
const NO_IMAGES_TEXT = "400 At most 0 image(s) may be provided in one prompt."
const TWO_IMAGES_TEXT = "400 At most 2 image(s) may be provided in one prompt."

function refusal(message: string, status = 400): Error {
	return Object.assign(new Error(message), { status })
}

/** A PNG header of `width` x `height`; the store reads only the header. */
function imageMessage(width: number, height: number) {
	const png = Buffer.alloc(24)
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
	png.writeUInt32BE(width, 16)
	png.writeUInt32BE(height, 20)
	return {
		role: "user",
		content: [
			{ type: "text", text: "look" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
		],
	}
}

let dir: string
let modelCount = 0
/** A server and model no other test has taught anything. */
let profile: ProviderSettings

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "image-limits-"))
	await loadLearnedImageLimits(dir)
	profile = { apiProvider: "openai", openAiBaseUrl: "http://epyc:8000/v1", openAiModelId: `model-${++modelCount}` }
})

afterEach(async () => {
	vi.useRealTimers()
	await fs.rm(dir, { recursive: true, force: true })
})

describe("learnFromImageRefusal", () => {
	it.each([
		{ name: "wrapped", message: `OpenAI completion error: ${ENCODER_CACHE_TEXT}` },
		{ name: "unwrapped", message: ENCODER_CACHE_TEXT },
	])("learns the area from vLLM's encoder cache refusal ($name)", async ({ message }) => {
		const sent = [imageMessage(400, 300), imageMessage(2880, 2160)]

		expect(await learnFromImageRefusal(refusal(message), sent, VISION, profile)).toBe(true)

		// The largest image sent, times 2704 / 3888, with 10% to spare.
		const expected = Math.floor(((2880 * 2160 * 2704) / 3888) * 0.9)
		expect(imageLimitsForModel(VISION, profile, 5).maxImagePixels).toBe(expected)
		const stored = JSON.parse(await fs.readFile(path.join(dir, "image-limits.json"), "utf8"))
		expect(Object.values(stored)).toContainEqual(expect.objectContaining({ maxImagePixels: expected }))
	})

	it("keeps the smaller of two learned areas", async () => {
		await learnFromImageRefusal(refusal(ENCODER_CACHE_TEXT), [imageMessage(2880, 2160)], VISION, profile)
		const first = imageLimitsForModel(VISION, profile, 5).maxImagePixels!
		await learnFromImageRefusal(refusal(ENCODER_CACHE_TEXT), [imageMessage(100, 100)], VISION, profile)

		expect(imageLimitsForModel(VISION, profile, 5).maxImagePixels).toBeLessThan(first)
	})

	it.each<{ name: string; info: Partial<ModelInfo>; pixels?: number; patches?: { size: number; count: number } }>([
		{ name: "an area", info: { maxImagePixels: 5_000 }, pixels: 5_000, patches: undefined },
		{ name: "a side", info: { maxImageSide: 1568 }, pixels: undefined, patches: undefined },
		{
			name: "tokens, in 28 px cells by default",
			info: { maxImageTokens: 1024 },
			pixels: undefined,
			patches: { size: 28, count: 1024 },
		},
		{
			name: "tokens in cells of its own size",
			info: { maxImageTokens: 1024, imagePatchSize: 42 },
			pixels: undefined,
			patches: { size: 42, count: 1024 },
		},
	])(
		"applies the model info's size limit, not a learned area, when it sets $name",
		async ({ info, pixels, patches }) => {
			await learnFromImageRefusal(refusal(ENCODER_CACHE_TEXT), [imageMessage(2880, 2160)], VISION, profile)

			expect(imageLimitsForModel({ ...VISION, ...info }, profile, 5)).toEqual({
				maxImageSide: info.maxImageSide,
				maxImagePixels: pixels,
				maxImagePatches: patches,
				maxImageBytes: 5 * 1024 * 1024,
			})
		},
	)

	it("learns the server's image count; the model info's count wins over it", async () => {
		expect(maxImagesForModel(VISION, profile)).toBeUndefined()

		expect(await learnFromImageRefusal(refusal(TWO_IMAGES_TEXT), [imageMessage(10, 10)], VISION, profile)).toBe(
			true,
		)

		expect(maxImagesForModel(VISION, profile)).toBe(2)
		expect(maxImagesForModel({ ...VISION, maxImagesPerRequest: 4 }, profile)).toBe(4)
		expect(maxImagesForModel({ ...VISION, supportsImages: false }, profile)).toBe(0)
	})

	it.each([
		NO_IMAGES_TEXT,
		"400 prepared model does not support image inputs",
		"image inputs are not supported",
		"vision is not supported",
	])("learns that the server takes no images from %j, without a limit for the history", async (message) => {
		expect(modelSeesImages(VISION, profile)).toBe(true)

		expect(await learnFromImageRefusal(refusal(message), [imageMessage(10, 10)], VISION, profile)).toBe(true)

		expect(modelSeesImages(VISION, profile)).toBe(false)
		expect(maxImagesForModel(VISION, profile)).toBe(0)
		expect(imageLimitsForModel(VISION, profile, 5)).toEqual({})
		// Another server running a model of the same name is not affected.
		expect(modelSeesImages(VISION, { ...profile, openAiBaseUrl: "http://other:8000/v1" })).toBe(true)
	})

	it("still learns noImages when model settings set maxImagesPerRequest", async () => {
		expect(
			await learnFromImageRefusal(
				refusal("400 prepared model does not support image inputs"),
				[imageMessage(10, 10)],
				{ ...VISION, maxImagesPerRequest: 4 },
				profile,
			),
		).toBe(true)

		expect(modelSeesImages({ ...VISION, maxImagesPerRequest: 4 }, profile)).toBe(false)
		expect(maxImagesForModel({ ...VISION, maxImagesPerRequest: 4 }, profile)).toBe(0)
	})

	it.each([
		{
			name: "a 400 about something else",
			error: refusal("400 animated GIF is not supported"),
			sent: [imageMessage(10, 10)],
			info: VISION,
		},
		{
			name: "a refusal text with another status",
			error: refusal(NO_IMAGES_TEXT, 500),
			sent: [imageMessage(10, 10)],
			info: VISION,
		},
		{
			name: "a request without images",
			error: refusal(NO_IMAGES_TEXT),
			sent: [{ role: "user", content: "hi" }],
			info: VISION,
		},
		{
			name: "an area refusal when the model settings set the image tokens",
			error: refusal(ENCODER_CACHE_TEXT),
			sent: [imageMessage(2880, 2160)],
			info: { ...VISION, maxImageTokens: 1024 },
		},
		{
			name: "a count refusal when the model settings set the count",
			error: refusal(TWO_IMAGES_TEXT),
			sent: [imageMessage(10, 10)],
			info: { ...VISION, maxImagesPerRequest: 4 },
		},
	])("learns nothing from $name", async ({ error, sent, info }) => {
		expect(await learnFromImageRefusal(error, sent, info, profile)).toBe(false)
		expect(maxImagesForModel(VISION, profile)).toBeUndefined()
		expect(imageLimitsForModel(VISION, profile, 5).maxImagePixels).toBeUndefined()
	})

	it("reads learned limits back after a restart and forgets them after 7 days", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		await learnFromImageRefusal(refusal(NO_IMAGES_TEXT), [imageMessage(10, 10)], VISION, profile)
		vi.resetModules()
		const restarted = await import("../imageLimits")
		await restarted.loadLearnedImageLimits(dir)

		vi.setSystemTime(Date.now() + LEARNED_IMAGE_LIMIT_TTL_MS - 1000)
		expect(restarted.modelSeesImages(VISION, profile)).toBe(false)
		vi.setSystemTime(Date.now() + 2000)
		expect(restarted.modelSeesImages(VISION, profile)).toBe(true)
	})

	it("learns a limit and asks for the retry even when the store cannot be written", async () => {
		await fs.rm(dir, { recursive: true, force: true })

		expect(await learnFromImageRefusal(refusal(NO_IMAGES_TEXT), [imageMessage(10, 10)], VISION, profile)).toBe(true)
		expect(modelSeesImages(VISION, profile)).toBe(false)
	})

	it("starts empty from an unreadable store and learns into it again", async () => {
		await fs.writeFile(path.join(dir, "image-limits.json"), "{ not json")
		vi.resetModules()
		const restarted = await import("../imageLimits")
		await restarted.loadLearnedImageLimits(dir)

		expect(restarted.modelSeesImages(VISION, profile)).toBe(true)
		await restarted.learnFromImageRefusal(refusal(NO_IMAGES_TEXT), [imageMessage(10, 10)], VISION, profile)
		expect(Object.keys(JSON.parse(await fs.readFile(path.join(dir, "image-limits.json"), "utf8")))).toHaveLength(1)
	})
})
