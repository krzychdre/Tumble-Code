// Regression tests for the background usage drain wiring bug.
//
// Bug: `handleBackgroundUsageDrain` was handed `abortStream` where
// `createBackgroundUsageDrain` expects `updateApiReqMsg`. Because the drain's
// `captureUsageData` calls that callback after every successful request, every
// write ended up invoking `abortStream()`, which reverts any in-progress diff
// edit and forces the approved save into the `fs.writeFile` recovery path,
// leaving freshly-written files as dirty buffers ("agreed to save but not
// saved" / "newer version on disk").
//
// See ai_plans/archive/2026-06/2026-06-04_fix-diff-view-already-open-dirty-save.md.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

import { TelemetryService } from "@tumble-code/telemetry"
import { TelemetryEventName } from "@tumble-code/types"

import { TaskStreamProcessor, type TaskStreamProcessorAccess } from "../TaskStreamProcessor"

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			capture: vi.fn(),
		},
	},
}))

function makeAccess(overrides: Partial<TaskStreamProcessorAccess> = {}): TaskStreamProcessorAccess {
	const apiReqMessage = { ts: 1, type: "say", say: "api_req_started", text: "{}" } as any
	return {
		taskId: "task-1",
		instanceId: "inst-1",
		abort: false,
		abandoned: false,
		apiConfiguration: { apiProvider: "anthropic" } as any,
		api: { getModel: () => ({ id: "claude-sonnet-4-6", info: {} }) } as any,
		_taskMode: "code",
		clineMessages: [apiReqMessage],
		assistantMessageContent: [],
		didFinishAbortingStream: false,
		diffViewProvider: {
			isEditing: true,
			revertChanges: vi.fn().mockResolvedValue(undefined),
		} as any,
		history: {
			saveClineMessages: vi.fn().mockResolvedValue(undefined),
			postEditedClineMessage: vi.fn().mockResolvedValue(undefined),
			updateClineMessage: vi.fn().mockResolvedValue(undefined),
		} as any,
		...overrides,
	} as unknown as TaskStreamProcessorAccess
}

function makeModelInfo() {
	return {
		maxTokens: 8192,
		contextWindow: 200000,
		supportsPromptCache: true,
		inputPrice: 3,
		outputPrice: 15,
	} as any
}

/** Single-item async iterator that completes immediately after the captured item. */
function doneIterator(): AsyncGenerator<any> {
	return {
		async next() {
			return { done: true, value: undefined }
		},
		async return() {
			return { done: true, value: undefined }
		},
		[Symbol.asyncIterator]() {
			return this
		},
	} as any
}

describe("TaskStreamProcessor background usage drain", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("reports usage through the updateApiReqMsg callback, never by aborting the stream", async () => {
		const access = makeAccess()
		const processor = new TaskStreamProcessor(access, {} as any)

		const updateApiReqMsg = vi.fn()
		const abortStream = processor.createAbortStreamFn(0, updateApiReqMsg)

		const drain = processor.createBackgroundUsageDrain(
			0,
			{ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: undefined },
			makeModelInfo(),
			doneIterator(),
			{ done: false, value: { type: "usage", inputTokens: 100, outputTokens: 50, totalCost: 0.01 } },
			// The drain must receive the message-updater, NOT abortStream.
			updateApiReqMsg,
			0,
		)

		await drain(0)

		// Usage was reported.
		expect(updateApiReqMsg).toHaveBeenCalled()
		// The drain reports usage as an *update*, never as a cancellation.
		for (const call of updateApiReqMsg.mock.calls) {
			expect(call[0]).toBeUndefined() // no cancelReason
		}
		// And it must never tear down an in-progress diff edit.
		expect(access.diffViewProvider.revertChanges).not.toHaveBeenCalled()
		expect(abortStream).toBeDefined()
	})

	it("abortStream (the function the drain must NOT be given) reverts an in-progress diff", async () => {
		const access = makeAccess()
		const processor = new TaskStreamProcessor(access, {} as any)

		const updateApiReqMsg = vi.fn()
		const abortStream = processor.createAbortStreamFn(0, updateApiReqMsg)

		await abortStream("streaming_failed")

		// This is precisely the destructive behavior that stranded dirty buffers
		// when abortStream was mistakenly wired into the usage drain.
		expect(access.diffViewProvider.revertChanges).toHaveBeenCalledTimes(1)
	})

	it("abortStream shows the view the rows it finished in place: the partial message and the request row (CORE-R7)", async () => {
		const partial = { ts: 2, type: "say", say: "text", text: "half", partial: true } as any
		const access = makeAccess()
		access.clineMessages.push(partial)
		const processor = new TaskStreamProcessor(access, {} as any)

		await processor.createAbortStreamFn(0, vi.fn())("streaming_failed")

		expect(partial.partial).toBe(false)
		expect((access.history.postEditedClineMessage as any).mock.calls.map(([m]: any[]) => m.ts)).toEqual([2, 1])
	})

	it("abortStream without a partial message shows only the request row", async () => {
		const access = makeAccess()
		const processor = new TaskStreamProcessor(access, {} as any)

		await processor.createAbortStreamFn(0, vi.fn())("user_cancelled")

		expect((access.history.postEditedClineMessage as any).mock.calls.map(([m]: any[]) => m.ts)).toEqual([1])
	})
})

// Regression: the drain is fire-and-forget and can outlive the task by up to
// DEFAULT_USAGE_COLLECTION_TIMEOUT_MS. For a parent disposed by delegation, a late
// saveClineMessages here re-stamps status (initialStatus "active") via taskMetadata,
// clobbering the "delegated" metadata and making the child finalize the whole task.
// The guard must suppress the persist once the owning task is aborted/abandoned, while
// still leaving the in-memory message update + telemetry intact.
// See ai_plans/archive/2026-06/2026-06-08_delegated-subtask-no-return.md.
describe("TaskStreamProcessor usage drain — abort/abandon persist guard", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	async function runDrainWithUsage(access: TaskStreamProcessorAccess) {
		const processor = new TaskStreamProcessor(access, {} as any)
		const updateApiReqMsg = vi.fn()
		const drain = processor.createBackgroundUsageDrain(
			0,
			{ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: undefined },
			makeModelInfo(),
			doneIterator(),
			{ done: false, value: { type: "usage", inputTokens: 100, outputTokens: 50, totalCost: 0.01 } },
			updateApiReqMsg,
			0,
		)
		await drain(0)
		return { updateApiReqMsg }
	}

	it("persists history for a live task (abort=false, abandoned=false)", async () => {
		const access = makeAccess({ abort: false, abandoned: false })

		const { updateApiReqMsg } = await runDrainWithUsage(access)

		expect(updateApiReqMsg).toHaveBeenCalled()
		expect(access.history.saveClineMessages).toHaveBeenCalledTimes(1)
	})

	it("does NOT persist history once the task has been aborted (delegated-parent clobber)", async () => {
		const access = makeAccess({ abort: true, abandoned: false })

		const { updateApiReqMsg } = await runDrainWithUsage(access)

		// The in-memory update + webview message refresh still run...
		expect(updateApiReqMsg).toHaveBeenCalled()
		// ...but the durable history write that would clobber "delegated" is suppressed.
		expect(access.history.saveClineMessages).not.toHaveBeenCalled()
	})

	it("does NOT persist history once the task has been abandoned", async () => {
		const access = makeAccess({ abort: false, abandoned: true })

		await runDrainWithUsage(access)

		expect(access.history.saveClineMessages).not.toHaveBeenCalled()
	})
})

// Regression: the event took its model and mode from the telemetry provider
// (the sidebar) and its current task, so a turn of a task in an editor tab or
// of a delegated subtask was reported without a model ("unknown" in the cloud
// metrics) or under another task's model. The drain states its own.
describe("TaskStreamProcessor usage drain - LLM Completion labels", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	async function drainCapture(access: TaskStreamProcessorAccess) {
		const processor = new TaskStreamProcessor(access, {} as any)
		const drain = processor.createBackgroundUsageDrain(
			0,
			{ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: undefined },
			makeModelInfo(),
			doneIterator(),
			{ done: false, value: { type: "usage", inputTokens: 100, outputTokens: 50, totalCost: 0.01 } },
			vi.fn(),
			0,
		)
		await drain(0)
		const capture = vi.mocked(TelemetryService.instance.capture)
		expect(capture).toHaveBeenCalledTimes(1)
		expect(capture.mock.calls[0][0]).toBe(TelemetryEventName.LLM_COMPLETION)
		return capture.mock.calls[0][1] as Record<string, unknown>
	}

	it("states the model, the provider and the mode of the task that made the call", async () => {
		const properties = await drainCapture(
			makeAccess({
				apiConfiguration: { apiProvider: "openai", openAiModelId: "GLM-5.3-Flash-NVFP4" } as any,
				api: { getModel: () => ({ id: "GLM-5.3-Flash-NVFP4", info: {} }) } as any,
				_taskMode: "architect",
			}),
		)

		expect(properties).toMatchObject({
			taskId: "task-1",
			completionKind: "task",
			modelId: "GLM-5.3-Flash-NVFP4",
			apiProvider: "openai",
			mode: "architect",
		})
	})

	it("leaves the mode out while the task mode is not known yet", async () => {
		const properties = await drainCapture(makeAccess({ _taskMode: undefined }))

		expect(properties).not.toHaveProperty("mode")
		expect(properties).toMatchObject({ modelId: "claude-sonnet-4-6", apiProvider: "anthropic" })
	})
})

// The cloud shows a task's duration as the sum of its requests: from sending each one
// to the end of its response stream, with every wait between requests left out.
describe("TaskStreamProcessor usage drain - request duration", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("measures from sending the request to the end of the stream, on the request row and the event", async () => {
		const access = makeAccess()
		const processor = new TaskStreamProcessor(access, {} as any)
		const info = makeModelInfo()
		vi.spyOn(performance, "now").mockReturnValue(4_500)

		await processor.createBackgroundUsageDrain(
			0,
			{ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: undefined },
			info,
			doneIterator(),
			{ done: false, value: { type: "usage", inputTokens: 100, outputTokens: 50, totalCost: 0.01 } },
			processor.createUpdateApiReqMsgFn(0, info),
			1_000,
		)(0)

		expect(JSON.parse(access.clineMessages[0].text!)).toMatchObject({ durationMs: 3_500 })
		expect(vi.mocked(TelemetryService.instance.capture).mock.calls[0][1]).toMatchObject({ durationMs: 3_500 })
	})

	it("does not mutate shared token accumulators when draining background usage", async () => {
		const access = makeAccess({
			streamingToolCallIndices: new Map(),
			diffViewProvider: {
				isEditing: false,
				revertChanges: vi.fn().mockResolvedValue(undefined),
				reset: vi.fn().mockResolvedValue(undefined),
			} as any,
		})
		const processor = new TaskStreamProcessor(access, {} as any)
		const info = makeModelInfo()

		// Reset accumulators as request N+1 would start fresh.
		await processor.resetStreamingState()
		const updateApiReqMsg = processor.createUpdateApiReqMsgFn(0, info)

		await processor.createBackgroundUsageDrain(
			0,
			{ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: undefined },
			info,
			doneIterator(),
			{ done: false, value: { type: "usage", inputTokens: 100, outputTokens: 50, totalCost: 0.01 } },
			updateApiReqMsg,
			0,
		)(0)

		expect(JSON.parse(access.clineMessages[0].text!)).toMatchObject({
			tokensIn: 100,
			tokensOut: 50,
			cost: 0.01,
		})
		// Shared accumulators used by request N+1 remain untouched.
		expect(processor.inputTokens).toBe(0)
		expect(processor.outputTokens).toBe(0)
		expect(processor.cacheWriteTokens).toBe(0)
		expect(processor.cacheReadTokens).toBe(0)
		expect(processor.totalCost).toBeUndefined()
	})

	it("keeps the drained tokens, cost and duration when a cancelled stream is aborted afterwards", async () => {
		const access = makeAccess()
		const processor = new TaskStreamProcessor(access, {} as any)
		const info = makeModelInfo()
		vi.spyOn(performance, "now").mockReturnValue(4_500)

		const updateApiReqMsg = processor.createUpdateApiReqMsgFn(0, info)
		const abortStream = processor.createAbortStreamFn(0, updateApiReqMsg)

		await processor.createBackgroundUsageDrain(
			0,
			{ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: undefined },
			info,
			doneIterator(),
			{ done: false, value: { type: "usage", inputTokens: 100, outputTokens: 50, totalCost: 0.01 } },
			updateApiReqMsg,
			1_000,
		)(0)

		// TaskApiLoop aborts once mid-stream, drains the rest, then aborts again from handleStreamError.
		await abortStream("user_cancelled")

		expect(JSON.parse(access.clineMessages[0].text!)).toMatchObject({
			tokensIn: 100,
			tokensOut: 50,
			cost: 0.01,
			durationMs: 3_500,
			cancelReason: "user_cancelled",
		})
		// The next request's shared accumulators stay untouched.
		expect(processor.inputTokens).toBe(0)
		expect(processor.totalCost).toBeUndefined()
	})

	it("threads ttftMs from the first chunk into the request row and preserves it on abort", async () => {
		const access = makeAccess()
		const processor = new TaskStreamProcessor(access, {} as any)
		const info = makeModelInfo()
		const now = vi.spyOn(performance, "now")

		now.mockReturnValue(1_600)
		processor.processChunk({ type: "usage", inputTokens: 0, outputTokens: 0 }, info)

		now.mockReturnValue(4_600)
		const updateApiReqMsg = processor.createUpdateApiReqMsgFn(0, info)
		const abortStream = processor.createAbortStreamFn(0, updateApiReqMsg)

		await processor.createBackgroundUsageDrain(
			0,
			{ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: undefined },
			info,
			doneIterator(),
			{ done: false, value: { type: "usage", inputTokens: 100, outputTokens: 50, totalCost: 0 } },
			updateApiReqMsg,
			1_000,
		)(0)

		expect(JSON.parse(access.clineMessages[0].text!)).toMatchObject({
			durationMs: 3_600,
			ttftMs: 600,
		})

		await abortStream("user_cancelled")

		expect(JSON.parse(access.clineMessages[0].text!)).toMatchObject({
			durationMs: 3_600,
			ttftMs: 600,
			cancelReason: "user_cancelled",
		})
	})

	it("omits ttftMs from the request row when no chunk was processed before draining", async () => {
		const access = makeAccess()
		const processor = new TaskStreamProcessor(access, {} as any)
		const info = makeModelInfo()
		vi.spyOn(performance, "now").mockReturnValue(2_000)

		await processor.createBackgroundUsageDrain(
			0,
			{ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: undefined },
			info,
			doneIterator(),
			{ done: false, value: { type: "usage", inputTokens: 100, outputTokens: 50, totalCost: 0 } },
			processor.createUpdateApiReqMsgFn(0, info),
			1_000,
		)(0)

		const payload = JSON.parse(access.clineMessages[0].text!)
		expect(payload).not.toHaveProperty("ttftMs")
		expect(payload).toMatchObject({ durationMs: 1_000 })
	})
})
