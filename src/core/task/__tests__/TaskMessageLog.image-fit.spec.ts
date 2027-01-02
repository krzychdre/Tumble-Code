// cd src && npx vitest run core/task/__tests__/TaskMessageLog.image-fit.spec.ts

import type { Anthropic } from "@anthropic-ai/sdk"
import { Jimp } from "jimp"

import { TaskMessageLog, type TaskMessageLogAccess } from "../TaskMessageLog"
import { runFitImageWorker } from "../../images/fitImagePool"
import { scaleImage } from "../../images/scaleImage"
import { threeFrameGif } from "../../tools/helpers/__tests__/gifFixture"

vi.mock("@tumble-code/core/fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tumble-code/core/fs")>()
	return {
		...actual,
		writeFileAtomic: vi.fn().mockResolvedValue(undefined),
		safeWriteJson: vi.fn().mockResolvedValue(undefined),
	}
})

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	return {
		...actual,
		mkdir: vi.fn().mockResolvedValue(undefined),
	}
})

vi.mock("../../task-persistence", () => ({
	saveApiMessages: vi.fn().mockResolvedValue(undefined),
	readApiMessages: vi.fn().mockResolvedValue([]),
	saveTaskMessages: vi.fn().mockResolvedValue(undefined),
	readTaskMessages: vi.fn().mockResolvedValue([]),
	taskMetadata: vi.fn(),
}))

// __mocks__/fitImagePool.ts runs the worker's functions inline.
vi.mock("../../images/fitImagePool")
const worker = vi.mocked(runFitImageWorker)

beforeEach(() => {
	worker.mockReset()
})

/** The incident: a JPEG stored as image/png (its header only, 64 x 48, within the limits). */
const JPEG_AS_PNG = Buffer.from("ffd8ffe000040000ffc0001108003000400300", "hex").toString("base64")

let bigPng: string

beforeAll(async () => {
	bigPng = (await new Jimp({ width: 400, height: 200, color: 0xff0000ff }).getBuffer("image/png")).toString("base64")
})

/** An image block as stored, its media type whatever it was given (not always a valid one). */
function imageBlock(data: string, media_type = "image/png"): Anthropic.ImageBlockParam {
	return { type: "image", source: { type: "base64", media_type, data } as Anthropic.Base64ImageSource }
}

function makeLog(supportsImages = true) {
	/** The current model's info; a test may switch it, as a mode switch does. */
	const model = { info: { supportsImages, maxImageSide: 100 } as Record<string, unknown> }
	const access = {
		taskId: "task-1",
		globalStoragePath: "/unused",
		apiConversationHistory: [] as any[],
		apiConfiguration: { apiProvider: "anthropic" },
		api: { getModel: () => ({ id: "m", info: model.info }) },
		providerRef: { deref: () => ({ getState: async () => ({ maxImageFileSize: 5 }) }) },
		userMessageContent: [] as any[],
		settlePendingToolResultSpills: async () => {},
		assistantMessageSavedToHistory: true,
		abort: false,
	}
	return { access, model, log: new TaskMessageLog(access as unknown as TaskMessageLogAccess) }
}

/** The image blocks of the stored history, as [media type, width x height]. */
async function storedImages(history: any[]) {
	const images = history.flatMap((message) => message.content.filter((block: any) => block.type === "image"))
	return Promise.all(
		images.map(async ({ source }: any) => {
			if (source.data === JPEG_AS_PNG) return [source.media_type, "unchanged"]
			const image = await Jimp.read(Buffer.from(source.data, "base64"))
			return [source.media_type, `${image.width}x${image.height}`]
		}),
	)
}

describe("TaskMessageLog fits images on every write to the history", () => {
	it("a user message: MIME type from the bytes, a large image scaled to the model", async () => {
		const { access, log } = makeLog()

		await log.addToApiConversationHistory({
			role: "user",
			content: [{ type: "text", text: "look" }, imageBlock(JPEG_AS_PNG), imageBlock(bigPng)],
		})

		expect(await storedImages(access.apiConversationHistory)).toEqual([
			["image/jpeg", "unchanged"],
			["image/png", "100x50"],
		])
	})

	it("pending tool results flushed before a delegation", async () => {
		const { access, log } = makeLog()
		access.userMessageContent = [{ type: "text", text: "File: shot.png" }, imageBlock(bigPng)]

		expect(await log.flushPendingToolResultsToHistory()).toBe(true)

		expect(await storedImages(access.apiConversationHistory)).toEqual([["image/png", "100x50"]])
	})

	it("an overwrite (a resumed task) repairs stored images; one that cannot be sent becomes a note", async () => {
		const { access, log } = makeLog()
		const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")

		await log.overwriteApiConversationHistory([
			{ role: "user", content: [imageBlock(JPEG_AS_PNG), imageBlock(svg, "image/svg+xml")] },
			{ role: "assistant", content: [{ type: "text", text: "ok" }] },
		])

		expect(await storedImages(access.apiConversationHistory)).toEqual([["image/jpeg", "unchanged"]])
		expect(access.apiConversationHistory[0].content[1]).toEqual({
			type: "text",
			text: expect.stringMatching(
				/^\[An image was not sent to the model: its bytes are not a PNG, JPEG, GIF, WebP or BMP/,
			),
		})
	})

	it("a pasted animated GIF: its first and last frames, announced for the model", async () => {
		const { access, log } = makeLog()

		await log.addToApiConversationHistory({
			role: "user",
			content: [imageBlock(threeFrameGif().toString("base64"), "image/gif")],
		})

		const [note, ...stills] = access.apiConversationHistory[0].content
		expect(note.text).toBe(
			"[An animated GIF with 3 frames. The two images that follow are its first and last frames.]",
		)
		expect(stills.map((block: any) => block.source.media_type)).toEqual(["image/png", "image/png"])
	})

	it("a model that takes no images gets the format fixed but no scaling", async () => {
		const { access, log } = makeLog(false)

		await log.addToApiConversationHistory({ role: "user", content: [imageBlock(JPEG_AS_PNG), imageBlock(bigPng)] })

		expect(await storedImages(access.apiConversationHistory)).toEqual([
			["image/jpeg", "unchanged"],
			["image/png", "400x200"],
		])
	})

	it("a switch to a model with smaller limits refits the images already in the history", async () => {
		const { access, model, log } = makeLog()
		model.info = { supportsImages: true }
		await log.addToApiConversationHistory({ role: "user", content: [imageBlock(bigPng)] })
		expect(await storedImages(access.apiConversationHistory)).toEqual([["image/png", "400x200"]])

		model.info = { supportsImages: true, maxImageSide: 100 }
		await log.addToApiConversationHistory({ role: "user", content: [{ type: "text", text: "next" }] })

		expect(await storedImages(access.apiConversationHistory)).toEqual([["image/png", "100x50"]])
	})

	it("an overwrite installs the given array at once and fits its images in it", async () => {
		const { access, log } = makeLog()
		const history = [{ role: "user", content: [imageBlock(bigPng)] }] as any[]

		const writing = log.overwriteApiConversationHistory(history)
		expect(access.apiConversationHistory).toBe(history)
		await writing

		expect(access.apiConversationHistory).toBe(history)
		expect(await storedImages(history)).toEqual([["image/png", "100x50"]])
	})

	it("an image the worker failed on stays as it was, for a later fit", async () => {
		worker.mockRejectedValueOnce(new Error("Workerpool Worker terminated Unexpectedly"))
		const { access, log } = makeLog()

		await log.addToApiConversationHistory({ role: "user", content: [imageBlock(bigPng)] })

		expect(access.apiConversationHistory[0].content).toEqual([imageBlock(bigPng)])
	})

	it("fits the images of a message in parallel", async () => {
		const waiting: (() => void)[] = []
		worker.mockImplementation(
			(request) => new Promise((resolve) => waiting.push(() => resolve(scaleImage(request)))),
		)
		const { log } = makeLog()

		const writing = log.addToApiConversationHistory({
			role: "user",
			content: [imageBlock(bigPng), imageBlock(bigPng)],
		})
		await vi.waitFor(() => expect(waiting).toHaveLength(2))
		waiting.forEach((resume) => resume())
		await writing
	})
})
