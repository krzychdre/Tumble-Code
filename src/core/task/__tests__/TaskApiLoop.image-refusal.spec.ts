// cd src && npx vitest run core/task/__tests__/TaskApiLoop.image-refusal.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { TaskApiLoop } from "../TaskApiLoop"
import { loadLearnedImageLimits } from "../../images/imageLimits"
import { logger } from "../../../utils/logging"

vi.mock("../../../utils/storage", () => ({ getCacheDirectoryPath: async (dir: string) => dir }))

const ENCODER_CACHE_REFUSAL =
	"OpenAI completion error: 400 image item with 3888 embedding tokens, which exceeds the pre-allocated encoder cache size 2704"
const NO_IMAGES_REFUSAL = "400 At most 0 image(s) may be provided in one prompt."

function pngHeader(width: number, height: number): string {
	const png = Buffer.alloc(24)
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
	png.writeUInt32BE(width, 16)
	png.writeUInt32BE(height, 20)
	return png.toString("base64")
}

function userImage(data: string) {
	return {
		role: "user",
		content: [
			{ type: "text", text: "what is in this picture?" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data } },
		],
	}
}

let modelCount = 0

/** A loop whose first `failures` requests are refused with `message`; its model takes images. */
function makeLoop(message: string, failures: number) {
	const failure = Object.assign(new Error(message), { status: 400 })
	let calls = 0
	const sent: any[][] = []
	const createMessage = vi.fn(async function* (_system: string, messages: any[]) {
		sent.push(structuredClone(messages))
		calls++
		if (calls <= failures) throw failure
		yield { type: "text" as const, text: "a cat" }
	})
	const access: any = {
		taskId: "task-1",
		instanceId: "inst-1",
		isBackground: false,
		abort: false,
		abandoned: false,
		apiConfiguration: {
			apiProvider: "openai",
			openAiBaseUrl: "http://epyc:8000/v1",
			openAiModelId: `m${++modelCount}`,
		},
		api: {
			getModel: vi.fn().mockReturnValue({ id: "test-model", info: { supportsImages: true } }),
			countTokens: vi.fn().mockResolvedValue(0),
			createMessage,
			cancelRequest: vi.fn(),
		},
		apiConversationHistory: [userImage(pngHeader(2880, 2160))],
		history: {
			// Stands in for the refit to the learned limit.
			overwriteApiConversationHistory: vi.fn(async () => {
				access.apiConversationHistory = [userImage(pngHeader(1200, 900))]
			}),
		},
		clineMessages: [],
		microcompactStrippedTokens: 0,
		skipPrevResponseIdOnce: false,
		providerRef: { deref: () => ({ getState: async () => ({ autoApprovalEnabled: true }) }) },
		getTaskMode: async () => "code",
		getTokenUsage: () => ({ contextTokens: 0 }),
		combineMessages: (messages: unknown[]) => messages,
		autoApprovalHandler: { checkAutoApprovalLimits: vi.fn().mockResolvedValue({ shouldProceed: true }) },
		askSay: { ask: vi.fn(), say: vi.fn().mockResolvedValue(undefined) },
		abortTask: vi.fn(),
	}
	const loop = new TaskApiLoop(access)
	vi.spyOn(loop, "getSystemPrompt").mockResolvedValue("system prompt")
	vi.spyOn((loop as any).retryHandler, "maybeWaitForProviderRateLimit").mockResolvedValue(undefined)
	vi.spyOn((loop as any).apiRequestBuilder, "buildToolsArray").mockResolvedValue({ allTools: [] })
	const backoff = vi.spyOn((loop as any).retryHandler, "backoffAndAnnounce").mockResolvedValue(undefined)
	return { loop, access, createMessage, sent, backoff, failure }
}

async function drain(stream: AsyncGenerator<any>) {
	const chunks: any[] = []
	for await (const chunk of stream) chunks.push(chunk)
	return chunks
}

/** The image blocks a request carried. */
const imagesIn = (messages: any[]) =>
	messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "image") : []))

let dir: string

beforeEach(async () => {
	vi.spyOn(logger, "info").mockImplementation(() => {})
	vi.spyOn(logger, "error").mockImplementation(() => {})
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "image-refusal-"))
	await loadLearnedImageLimits(dir)
})

afterEach(async () => {
	vi.restoreAllMocks()
	await fs.rm(dir, { recursive: true, force: true })
})

describe("TaskApiLoop: a refused image teaches its limit", () => {
	it("refits the history after vLLM's encoder cache refusal and retries at once", async () => {
		const { loop, access, createMessage, sent, backoff } = makeLoop(ENCODER_CACHE_REFUSAL, 1)

		expect(await drain(loop.attemptApiRequest())).toEqual([{ type: "text", text: "a cat" }])

		expect(createMessage).toHaveBeenCalledTimes(2)
		expect(backoff).not.toHaveBeenCalled()
		expect(access.history.overwriteApiConversationHistory).toHaveBeenCalledTimes(1)
		// The retry is built from the rewritten history.
		expect(imagesIn(sent[1])[0].source.data).toBe(pngHeader(1200, 900))
	})

	it.each([
		{ refusal: NO_IMAGES_REFUSAL, kept: [] },
		{ refusal: "400 prepared model does not support image inputs", kept: [] },
		{ refusal: "400 At most 1 image(s) may be provided in one prompt.", kept: [pngHeader(20, 20)] },
	])(
		"leaves the images over the server's count out of the request ($kept.length kept), and keeps them in the history",
		async ({ refusal, kept }) => {
			const { loop, access, sent } = makeLoop(refusal, 1)
			access.apiConversationHistory = [userImage(pngHeader(10, 10)), userImage(pngHeader(20, 20))]
			access.history.overwriteApiConversationHistory.mockResolvedValue(undefined)

			await drain(loop.attemptApiRequest())

			expect(imagesIn(sent[0])).toHaveLength(2)
			expect(imagesIn(sent[1]).map((block) => block.source.data)).toEqual(kept)
			expect(imagesIn(access.apiConversationHistory)).toHaveLength(2)
		},
	)

	it("sends a fourth refusal down the normal path, its retry counted from 0", async () => {
		const { loop, createMessage, backoff, failure } = makeLoop(ENCODER_CACHE_REFUSAL, 4)

		await drain(loop.attemptApiRequest())

		// The request and three refits, then one backoff retry that succeeds.
		expect(createMessage).toHaveBeenCalledTimes(5)
		expect(backoff).toHaveBeenCalledTimes(1)
		expect(backoff).toHaveBeenCalledWith(0, failure)
	})
})
