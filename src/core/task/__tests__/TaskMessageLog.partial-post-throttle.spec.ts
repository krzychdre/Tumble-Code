// cd src && ./node_modules/.bin/vitest run core/task/__tests__/TaskMessageLog.partial-post-throttle.spec.ts

// Every streamed chunk of a partial message (the answer text, the reasoning)
// posted the WHOLE message so far to the webview, and the webview re-rendered
// the chat for each post: quadratic in the message length, and at a few
// hundred tokens per second the chat fell far behind the model. Partial updates
// are now posted at most once per interval (TaskMessageLog). These tests stream
// through the real processor, `say` and message log, and record what reaches
// the provider: only the number of intermediate partial posts drops; the first
// chunk shows at once, held text goes out before any other message, on a stall,
// on abort and on stream error, and every message ends with its complete text.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import type { ClineMessage } from "@tumble-code/types"

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: { instance: { capture: vi.fn() } },
}))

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
	saveTaskMessages: vi.fn().mockResolvedValue(undefined),
	readTaskMessages: vi.fn().mockResolvedValue([]),
	saveApiMessages: vi.fn().mockResolvedValue(undefined),
	readApiMessages: vi.fn().mockResolvedValue([]),
	taskMetadata: vi.fn().mockResolvedValue({ historyItem: { id: "task-throttle" }, tokenUsage: {} }),
}))

vi.mock("../../assistant-message", () => ({
	presentAssistantMessage: vi.fn(),
}))

import { presentAssistantMessage } from "../../assistant-message"
import { TaskStreamProcessor, type TaskStreamProcessorAccess } from "../TaskStreamProcessor"
import { TaskAskSay } from "../TaskAskSay"
import { TaskMessageLog, PARTIAL_UPDATE_POST_INTERVAL_MS } from "../TaskMessageLog"
import { formatReasoningText } from "../reasoningFormatter"
import { PARTIAL_ARGS_PARSE_INTERVAL_MS } from "../../assistant-message/NativeToolCallParser"

/** What one post to the view carried, read when it was posted (the message object changes later). */
interface Post {
	kind: "created" | "updated" | "edited"
	ts: number
	say?: string
	text?: string
	partial?: boolean
}

const TASK_ID = "task-throttle"

function makeHarness() {
	const posts: Post[] = []
	const record = (kind: Post["kind"], message: ClineMessage) =>
		posts.push({ kind, ts: message.ts, say: message.say, text: message.text, partial: message.partial })

	const provider = {
		getCurrentTask: () => ({ taskId: TASK_ID }),
		subagentRegistry: { isWatched: () => false },
		postClineMessageAdded: vi.fn(async (_task: unknown, message: ClineMessage) => {
			record("created", message)
			return true
		}),
		postEditedClineMessage: vi.fn(async (_task: unknown, message: ClineMessage) => record("edited", message)),
		postMessageToWebview: vi.fn(async (posted: { clineMessage: ClineMessage }) =>
			record("updated", posted.clineMessage),
		),
		postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
		updateTaskHistory: vi.fn().mockResolvedValue(undefined),
	}

	const access = {
		taskId: TASK_ID,
		instanceId: "inst-1",
		abort: false,
		abandoned: false,
		isBackground: false,
		globalStoragePath: "/tmp/storage",
		cwd: "/tmp",
		taskNumber: 1,
		_taskMode: "code",
		_taskApiConfigName: "test",
		taskApiConfigReady: Promise.resolve(),
		toolUsage: {},
		debouncedEmitTokenUsage: vi.fn(),
		restoreTodoListForTask: vi.fn(),
		cloudSyncedMessageTimestamps: new Set<number>(),
		apiConversationHistory: [],
		apiConfiguration: { apiProvider: "openrouter" } as any,
		currentStreamingContentIndex: 0,
		currentStreamingDidCheckpoint: false,
		assistantMessageContent: [],
		didCompleteReadingStream: false,
		userMessageContent: [],
		userMessageContentReady: false,
		didRejectTool: false,
		didAlreadyUseTool: false,
		didToolFailInCurrentTurn: false,
		assistantMessageSavedToHistory: false,
		presentAssistantMessageLocked: false,
		presentAssistantMessageHasPendingUpdates: false,
		streamingToolCallIndices: new Map<string, number>(),
		isStreaming: false,
		isWaitingForFirstChunk: false,
		clineMessages: [] as ClineMessage[],
		didFinishAbortingStream: false,
		consecutiveNoAssistantMessagesCount: 0,
		lastMessageTs: undefined as number | undefined,
		api: { getModel: () => ({ id: "test-model", info: { contextWindow: 200000 } }) } as any,
		providerRef: { deref: () => provider } as any,
		emit: vi.fn(),
		pushToolResultToUserContent: vi.fn().mockReturnValue(true),
		diffViewProvider: { reset: vi.fn().mockResolvedValue(undefined), isEditing: false } as any,
	} as any
	access.history = new TaskMessageLog(access)
	access.askSay = new TaskAskSay(access)

	// The real presentAssistantMessage shows a streamed text block as a "text" say.
	vi.mocked(presentAssistantMessage).mockImplementation(() => {
		const block = access.assistantMessageContent.at(-1)
		if (block?.type === "text") {
			void access.askSay.say("text", block.content, undefined, block.partial)
		}
		return Promise.resolve()
	})

	const processor = new TaskStreamProcessor(access as TaskStreamProcessorAccess, access)
	return { access, processor, posts, history: access.history as TaskMessageLog }
}

const modelInfo = { contextWindow: 200000, supportsPromptCache: false } as any

/** Splits `text` into chunks of `size` characters, like a token stream. */
function chunksOf(text: string, size: number): string[] {
	const chunks: string[] = []
	for (let i = 0; i < text.length; i += size) {
		chunks.push(text.slice(i, i + size))
	}
	return chunks
}

/** A 44 KB text with section titles glued to sentence ends (the reasoning formatter splits them). */
const longText = Array.from(
	{ length: 500 },
	(_, i) => `Step ${i}: the model reads the code and checks the tests.**Plan ${i}** it edits the file.\n`,
).join("")

type Step = { reasoning: string } | { text: string }

/** Streams `steps` with `gapMs` between chunks and finishes the stream; returns what was posted. */
async function runStream(steps: Step[], gapMs: number, chunkSize = 4) {
	const harness = makeHarness()
	await harness.processor.resetStreamingState()
	for (const step of steps) {
		const [type, text] =
			"reasoning" in step ? (["reasoning", step.reasoning] as const) : (["text", step.text] as const)
		for (const chunk of chunksOf(text, chunkSize)) {
			await vi.advanceTimersByTimeAsync(gapMs)
			harness.processor.processChunk({ type, text: chunk }, modelInfo)
		}
	}
	await harness.processor.finalizeStream()
	await vi.advanceTimersByTimeAsync(0)
	return harness
}

const postsOf = (posts: Post[], say: string) => posts.filter((post) => post.say === say)
const bytes = (posts: Post[]) => posts.reduce((sum, post) => sum + (post.text?.length ?? 0), 0)

/** The messages without their timestamps (a throttled and an unthrottled run differ only in ts). */
const withoutTs = (messages: ClineMessage[]) => messages.map(({ ts: _ts, ...rest }) => rest)

describe("TaskMessageLog partial update posts", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: 1_000_000 })
		vi.clearAllMocks()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("uses the tool-argument preview interval (API P2)", () => {
		expect(PARTIAL_UPDATE_POST_INTERVAL_MS).toBe(PARTIAL_ARGS_PARSE_INTERVAL_MS)
	})

	it.each([
		["the answer text", "text", longText],
		["the reasoning", "reasoning", formatReasoningText(longText)],
	] as const)(
		"posts 44 KB of %s at most once per interval, the first chunk at once and the complete text at the end",
		async (_name, say, complete) => {
			const chunkCount = Math.ceil(longText.length / 4)
			// 2 ms per chunk: 500 tokens per second.
			const { access, posts } = await runStream(
				[say === "text" ? { text: longText } : { reasoning: longText }],
				2,
			)
			if (say === "text") {
				// The API loop closes the text block after finalizeStream (finalizeStreamAndProcessResults).
				await access.askSay.say("text", longText, undefined, false)
			}
			const own = postsOf(posts, say)

			expect(own[0]).toMatchObject({ kind: "created", text: longText.slice(0, 4), partial: true })

			// Before: one post of the whole text so far per chunk, 10,946 posts and
			// about 245 million characters. After: about one per interval.
			const streamMs = chunkCount * 2
			expect(own.length).toBeLessThanOrEqual(streamMs / PARTIAL_UPDATE_POST_INTERVAL_MS + 5)
			expect(bytes(own)).toBeLessThan(15_000_000)

			// One final post: the held partial update it supersedes is not sent as well.
			expect(own.at(-1)).toMatchObject({ kind: "updated", text: complete, partial: false })
			expect(own.filter((post) => !post.partial)).toHaveLength(1)
			expect(access.clineMessages).toEqual([expect.objectContaining({ say, text: complete, partial: false })])

			// Every post shows a longer start of the text: nothing reordered or lost
			// (undoing the reasoning title formatting, which the text never contains).
			const unformat = (text: string) => text.replace(/([.!?])\n\n\*\*/g, "$1**")
			let shown = 0
			for (const post of own) {
				const raw = unformat(post.text!)
				expect(longText.startsWith(raw)).toBe(true)
				expect(raw.length).toBeGreaterThanOrEqual(shown)
				shown = raw.length
			}

			// Nothing is held back after the stream ended.
			const count = posts.length
			await vi.advanceTimersByTimeAsync(PARTIAL_UPDATE_POST_INTERVAL_MS * 2)
			expect(posts).toHaveLength(count)
		},
	)

	it("posts held text within one interval when the stream stalls", async () => {
		const { processor, posts } = makeHarness()
		await processor.resetStreamingState()

		processor.processChunk({ type: "reasoning", text: "First " }, modelInfo)
		await vi.advanceTimersByTimeAsync(10)
		processor.processChunk({ type: "reasoning", text: "second " }, modelInfo)
		await vi.advanceTimersByTimeAsync(0)
		expect(postsOf(posts, "reasoning").map((post) => post.text)).toEqual(["First "])

		await vi.advanceTimersByTimeAsync(PARTIAL_UPDATE_POST_INTERVAL_MS)
		expect(postsOf(posts, "reasoning").map((post) => post.text)).toEqual(["First ", "First second "])
	})

	it("posts held reasoning before the text message is created, and interleaved reasoning still works", async () => {
		const { access, posts } = await runStream(
			[
				{ reasoning: "Thinking about the first part.\n" },
				{ text: "Here is " },
				{ reasoning: "More.**Next** thoughts" },
			],
			5,
			2,
		)

		const textCreated = posts.findIndex((post) => post.say === "text" && post.kind === "created")
		expect(postsOf(posts.slice(0, textCreated), "reasoning").at(-1)?.text).toBe("Thinking about the first part.\n")

		expect(access.clineMessages.map((m: ClineMessage) => [m.say, m.text, m.partial])).toEqual([
			["reasoning", "Thinking about the first part.\n", true],
			["text", "Here is ", true],
			["reasoning", formatReasoningText("Thinking about the first part.\nMore.**Next** thoughts"), false],
		])
	})

	it("ends with the same messages and the same last post per message as an unthrottled stream", async () => {
		const steps: Step[] = [
			{ reasoning: longText.slice(0, 3_000) },
			{ text: "Let me look at the file. " },
			{ reasoning: longText.slice(3_000, 5_000) },
			{ text: "Done." },
		]

		// Chunks further apart than the interval are never held back.
		const unthrottled = await runStream(steps, PARTIAL_UPDATE_POST_INTERVAL_MS + 1, 3)
		const throttled = await runStream(steps, 2, 3)

		expect(throttled.posts.length).toBeLessThan(unthrottled.posts.length / 10)
		expect(withoutTs(throttled.access.clineMessages)).toEqual(withoutTs(unthrottled.access.clineMessages))

		const lastPostPerMessage = (posts: Post[]) => {
			const byMessage = new Map<number, Omit<Post, "ts">>()
			for (const { ts, ...post } of posts) {
				byMessage.set(ts, post)
			}
			return [...byMessage.values()]
		}
		expect(lastPostPerMessage(throttled.posts)).toEqual(lastPostPerMessage(unthrottled.posts))
	})

	it.each([
		["a user cancel", "user_cancelled", undefined],
		["a stream error", "streaming_failed", "Stream terminated by provider: boom"],
	] as const)("posts held reasoning when %s closes the message", async (_name, reason, failure) => {
		const { access, processor, posts } = makeHarness()
		await processor.resetStreamingState()
		access.clineMessages.push({ ts: 1, type: "say", say: "api_req_started", text: "{}" })
		const abortStream = processor.createAbortStreamFn(0, vi.fn())

		processor.processChunk({ type: "reasoning", text: "Thinking " }, modelInfo)
		await vi.advanceTimersByTimeAsync(10)
		processor.processChunk({ type: "reasoning", text: "harder" }, modelInfo)
		if (reason === "user_cancelled") {
			access.abort = true
		}
		await abortStream(reason, failure)

		// A view that takes edited messages gets the closed message; any other
		// view (the CLI) gets the held text as an update just before.
		expect(postsOf(posts, "reasoning").slice(-2)).toEqual([
			expect.objectContaining({ kind: "updated", text: "Thinking harder", partial: false }),
			expect.objectContaining({ kind: "edited", text: "Thinking harder", partial: false }),
		])
	})

	it("drops a held post when the task is disposed or its message list is replaced", async () => {
		for (const end of ["dispose", "overwrite"] as const) {
			const { processor, posts, history } = makeHarness()
			await processor.resetStreamingState()

			processor.processChunk({ type: "reasoning", text: "a" }, modelInfo)
			processor.processChunk({ type: "reasoning", text: "b" }, modelInfo)
			if (end === "dispose") {
				history.dropHeldPartialPost()
			} else {
				await history.overwriteClineMessages([])
			}

			await vi.advanceTimersByTimeAsync(PARTIAL_UPDATE_POST_INTERVAL_MS * 2)
			expect(postsOf(posts, "reasoning")).toEqual([expect.objectContaining({ kind: "created", text: "a" })])
		}
	})
})
