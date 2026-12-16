import * as path from "path"

import { resolveImageMentions, type ResolveImageMentionsOptions } from "../resolveImageMentions"

vi.mock("../../tools/helpers/imageHelpers", async (importActual) => ({
	...(await importActual<typeof import("../../tools/helpers/imageHelpers")>()),
	readImageForModel: vi.fn(),
}))

import { readImageForModel } from "../../tools/helpers/imageHelpers"

const mockReadImageForModel = vi.mocked(readImageForModel)

/** An image as readImageForModel answers it, `sentBytes` large. */
function image(dataUrls: string[], sentBytes = 1000) {
	return {
		dataUrls,
		sentBytes,
		fileBytes: sentBytes,
		source: { width: 10, height: 10 },
		sent: { width: 10, height: 10 },
	}
}

const png = (name: string) => `data:image/png;base64,${Buffer.from(name).toString("base64")}`

const LIMITS = { maxImageSide: 1568, maxImageBytes: 5 * 1024 * 1024 }

function resolve(text: string, options: Partial<ResolveImageMentionsOptions> = {}) {
	return resolveImageMentions({
		text,
		images: [],
		cwd: "/workspace",
		supportsImages: true,
		imageLimits: LIMITS,
		maxTotalImageSize: 20,
		...options,
	})
}

describe("resolveImageMentions", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("appends the fitted image of a local png mention", async () => {
		mockReadImageForModel.mockResolvedValue(image([png("cat")]))

		const result = await resolve("Please look at @/assets/cat.png")

		expect(mockReadImageForModel).toHaveBeenCalledWith(path.resolve("/workspace", "assets/cat.png"), LIMITS)
		expect(result.text).toBe("Please look at @/assets/cat.png")
		expect(result.images).toEqual([png("cat")])
	})

	it("attaches both stills of an animated gif (matching read_file)", async () => {
		mockReadImageForModel.mockResolvedValue({ ...image([png("first"), png("last")]), animatedFrames: 12 })

		const result = await resolve("See @/animation.gif")

		expect(result.images).toEqual([png("first"), png("last")])
	})

	it("ignores non-image mentions", async () => {
		const result = await resolve("See @/src/index.ts")

		expect(mockReadImageForModel).not.toHaveBeenCalled()
		expect(result.images).toEqual([])
	})

	it.each([
		{ name: "an unreadable file", answer: () => mockReadImageForModel.mockRejectedValue(new Error("ENOENT")) },
		{
			name: "an image that cannot be sent",
			answer: () => mockReadImageForModel.mockResolvedValue({ refused: "its bytes are not a PNG" }),
		},
	])("skips $name", async ({ answer }) => {
		answer()

		expect((await resolve("See @/icon.svg")).images).toEqual([])
	})

	it("respects rooIgnoreController", async () => {
		mockReadImageForModel.mockResolvedValue(image([png("secret")]))
		const rooIgnoreController = { validateAccess: vi.fn().mockReturnValue(false) }

		const result = await resolve("See @/secret.jpg", { rooIgnoreController })

		expect(rooIgnoreController.validateAccess).toHaveBeenCalledWith("secret.jpg")
		expect(mockReadImageForModel).not.toHaveBeenCalled()
		expect(result.images).toEqual([])
	})

	it("dedupes a repeated mention", async () => {
		mockReadImageForModel.mockResolvedValue(image([png("a")]))

		expect(await resolve("@/a.png and again @/a.png")).toMatchObject({ images: [png("a")] })
	})

	it("skips images when the model takes none", async () => {
		const result = await resolve("See @/cat.png", { supportsImages: false })

		expect(mockReadImageForModel).not.toHaveBeenCalled()
		expect(result.images).toEqual([])
	})

	it("skips an image that would take the images sent past the total limit", async () => {
		mockReadImageForModel
			.mockResolvedValueOnce(image([png("a")], 600 * 1024))
			.mockResolvedValueOnce(image([png("b")], 600 * 1024))

		const result = await resolve("@/a.png @/b.png", { maxTotalImageSize: 1 })

		expect(result.images).toEqual([png("a")])
	})
})
