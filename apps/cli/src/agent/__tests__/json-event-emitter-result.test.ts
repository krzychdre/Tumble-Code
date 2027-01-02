import type { ClineMessage } from "@tumble-code/types"
import { Writable } from "stream"

import type { TaskCompletedEvent } from "../events.js"
import { JsonEventEmitter } from "../json-event-emitter.js"
import { AgentLoopState, type AgentStateInfo } from "../agent-state.js"
import { createMockClient } from "./helpers.js"

function createMockStdout(): { stdout: NodeJS.WriteStream; lines: () => Record<string, unknown>[] } {
	const chunks: string[] = []

	const writable = new Writable({
		write(chunk, _encoding, callback) {
			chunks.push(chunk.toString())
			callback()
		},
	}) as unknown as NodeJS.WriteStream

	const lines = () =>
		chunks
			.join("")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as Record<string, unknown>)

	return { stdout: writable, lines }
}

function emitMessage(emitter: JsonEventEmitter, message: ClineMessage): void {
	;(emitter as unknown as { handleMessage: (msg: ClineMessage, isUpdate: boolean) => void }).handleMessage(
		message,
		false,
	)
}

function emitTaskCompleted(emitter: JsonEventEmitter, event: TaskCompletedEvent): void {
	;(emitter as unknown as { handleTaskCompleted: (taskCompleted: TaskCompletedEvent) => void }).handleTaskCompleted(
		event,
	)
}

function createAskCompletionMessage(ts: number, text = ""): ClineMessage {
	return {
		ts,
		type: "ask",
		ask: "completion_result",
		partial: false,
		text,
	} as ClineMessage
}

function createCompletedStateInfo(message: ClineMessage): AgentStateInfo {
	return {
		state: AgentLoopState.IDLE,
		isWaitingForInput: true,
		isRunning: false,
		isStreaming: false,
		currentAsk: "completion_result",
		lastMessage: message,
	}
}

describe("JsonEventEmitter result emission", () => {
	it("prefers current completion message content over stale cached completion text", () => {
		const { stdout, lines } = createMockStdout()
		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })

		emitMessage(emitter, {
			ts: 100,
			type: "say",
			say: "completion_result",
			partial: false,
			text: "FIRST",
		} as ClineMessage)

		const firstCompletionMessage = createAskCompletionMessage(101, "")
		emitTaskCompleted(emitter, {
			success: true,
			stateInfo: createCompletedStateInfo(firstCompletionMessage),
			message: firstCompletionMessage,
		})

		const secondCompletionMessage = createAskCompletionMessage(102, "SECOND")
		emitTaskCompleted(emitter, {
			success: true,
			stateInfo: createCompletedStateInfo(secondCompletionMessage),
			message: secondCompletionMessage,
		})

		const output = lines().filter((line) => line.type === "result")
		expect(output).toHaveLength(2)
		expect(output[0]?.content).toBe("FIRST")
		expect(output[1]?.content).toBe("SECOND")
	})

	it("clears cached completion text after each result emission", () => {
		const { stdout, lines } = createMockStdout()
		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })

		emitMessage(emitter, {
			ts: 200,
			type: "say",
			say: "completion_result",
			partial: false,
			text: "FIRST",
		} as ClineMessage)

		const firstCompletionMessage = createAskCompletionMessage(201, "")
		emitTaskCompleted(emitter, {
			success: true,
			stateInfo: createCompletedStateInfo(firstCompletionMessage),
			message: firstCompletionMessage,
		})

		const secondCompletionMessage = createAskCompletionMessage(202, "")
		emitTaskCompleted(emitter, {
			success: true,
			stateInfo: createCompletedStateInfo(secondCompletionMessage),
			message: secondCompletionMessage,
		})

		const output = lines().filter((line) => line.type === "result")
		expect(output).toHaveLength(2)
		expect(output[0]?.content).toBe("FIRST")
		expect(output[1]).not.toHaveProperty("content")
	})

	// DEF-C28: `cost` was the last api_req_started only, so a task of several
	// requests reported the price of its final one.
	it("reports the cost of every request of the task, not the last one", () => {
		const { stdout, lines } = createMockStdout()
		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })

		const apiReq = (ts: number, cost: number, tokensIn: number, tokensOut: number) =>
			({
				ts,
				type: "say",
				say: "api_req_started",
				partial: false,
				text: JSON.stringify({ cost, tokensIn, tokensOut, cacheWrites: 0, cacheReads: 0 }),
			}) as ClineMessage

		emitMessage(emitter, apiReq(300, 0.25, 100, 10))
		emitMessage(emitter, apiReq(301, 0.5, 200, 20))
		// The same request updated in place must not be counted twice.
		emitMessage(emitter, apiReq(301, 0.5, 200, 20))

		const completion = createAskCompletionMessage(302, "DONE")
		emitTaskCompleted(emitter, {
			success: true,
			stateInfo: createCompletedStateInfo(completion),
			message: completion,
		})

		const result = lines().find((line) => line.type === "result")
		expect(result?.cost).toMatchObject({ totalCost: 0.75, inputTokens: 300, outputTokens: 30 })
	})

	// The extension sends api_req_started complete without a price, then writes
	// the price into the same message (same ts) when the request ends; the
	// duplicate filter used to drop that update.
	it("counts a price written into an already-seen request", () => {
		const { stdout, lines } = createMockStdout()
		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })

		const started = { ts: 400, type: "say", say: "api_req_started", partial: false } as const
		emitMessage(emitter, { ...started, text: JSON.stringify({ apiProtocol: "openai" }) } as ClineMessage)
		emitMessage(emitter, {
			...started,
			text: JSON.stringify({ apiProtocol: "openai", cost: 0.125, tokensIn: 50, tokensOut: 5 }),
		} as ClineMessage)

		const completion = createAskCompletionMessage(401, "DONE")
		emitTaskCompleted(emitter, {
			success: true,
			stateInfo: createCompletedStateInfo(completion),
			message: completion,
		})

		const result = lines().find((line) => line.type === "result")
		expect(result?.cost).toMatchObject({ totalCost: 0.125, inputTokens: 50, outputTokens: 5 })
	})
	// D11 step 4: a state push reports its state change events (taskCompleted
	// among them) before its deliveries, so the result of a push that both
	// brings a priced request and ends the task finds that price only in the
	// client's copy of the transcript (getMessages), not in the deliveries yet.
	it("counts the price of a request that arrives in the same push as the task's end", () => {
		const { stdout, lines } = createMockStdout()
		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })
		const { client } = createMockClient()
		emitter.attachToClient(client)

		client.beginHistoryReplay()
		client.handleMessage({
			type: "state",
			state: {
				clineMessages: [
					{ ts: 500, type: "say", say: "text", text: "Old prompt" },
					{
						ts: 501,
						type: "say",
						say: "api_req_started",
						text: JSON.stringify({ cost: 0.2, tokensIn: 40, tokensOut: 4 }),
					},
					{ ts: 502, type: "ask", ask: "completion_result", text: "" },
					{ ts: 503, type: "ask", ask: "resume_completed_task", partial: false },
				],
			},
		} as never)

		const result = lines().find((line) => line.type === "result")
		expect(result?.cost).toMatchObject({ totalCost: 0.2, inputTokens: 40, outputTokens: 4 })
	})

	it("retains only lightweight cost fields instead of full ClineMessage objects", () => {
		const { stdout } = createMockStdout()
		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })

		emitMessage(emitter, {
			ts: 600,
			type: "say",
			say: "api_req_started",
			partial: false,
			text: JSON.stringify({
				request: "huge-prompt-body".repeat(100),
				cost: 0.5,
				tokensIn: 120,
				tokensOut: 30,
				cacheWrites: 10,
				cacheReads: 5,
			}),
		} as ClineMessage)

		const costMessages = (emitter as unknown as { costMessages: Map<number, Record<string, unknown>> }).costMessages
		expect(costMessages.get(600)).toEqual({
			ts: 600,
			cost: 0.5,
			tokensIn: 120,
			tokensOut: 30,
			cacheWrites: 10,
			cacheReads: 5,
		})
	})

	it("preserves initial batch IDs and costs across NO_TASK -> active transition and clears when leaving the task", () => {
		const { stdout } = createMockStdout()
		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })
		const { client } = createMockClient()
		emitter.attachToClient(client)

		// Drives real MessageProcessor.handleMessageUpdated ordering:
		// emitDeliveries() runs BEFORE emitStateChangeEvents().
		client.handleMessage({
			type: "messageUpdated",
			clineMessage: {
				ts: 700,
				type: "say",
				say: "api_req_started",
				partial: false,
				text: JSON.stringify({ cost: 1, tokensIn: 10, tokensOut: 1 }),
			},
		} as never)

		const seen = (emitter as unknown as { seenMessageIds: Set<number> }).seenMessageIds
		const costs = (emitter as unknown as { costMessages: Map<number, unknown> }).costMessages
		expect(seen.has(700)).toBe(true)
		expect(costs.has(700)).toBe(true)

		// An empty state push transitions back to NO_TASK and clears per-task tracking.
		client.handleMessage({ type: "state", state: { clineMessages: [] } } as never)

		expect(seen.size).toBe(0)
		expect(costs.size).toBe(0)
	})

	it("swallows EPIPE errors without rejecting flush and stops further writes", async () => {
		let writes = 0
		const stdout = new Writable({
			write(_chunk, _encoding, callback) {
				writes += 1
				const err = Object.assign(new Error("broken pipe"), { code: "EPIPE" })
				callback(err)
			},
		}) as unknown as NodeJS.WriteStream

		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })
		emitMessage(emitter, { ts: 800, type: "say", say: "text", partial: false, text: "first" } as ClineMessage)
		await expect(emitter.flush()).resolves.toBeUndefined()

		emitMessage(emitter, { ts: 801, type: "say", say: "text", partial: false, text: "second" } as ClineMessage)
		await expect(emitter.flush()).resolves.toBeUndefined()
		expect(writes).toBe(1)
		emitter.detach()
	})

	it("unblocks drain backpressure when callback receives EPIPE without emitting error or close", async () => {
		const stdout = new Writable({
			highWaterMark: 1,
			autoDestroy: false,
			emitClose: false,
			write(_chunk, _encoding, callback) {
				setTimeout(() => {
					const err = Object.assign(new Error("broken pipe"), { code: "EPIPE" })
					callback(err)
				}, 10)
			},
		}) as unknown as NodeJS.WriteStream

		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })
		emitMessage(emitter, {
			ts: 850,
			type: "say",
			say: "text",
			partial: false,
			text: "backpressured epipe payload",
		} as ClineMessage)

		await expect(emitter.flush()).resolves.toBeUndefined()
		expect((emitter as unknown as { stdoutClosed: boolean }).stdoutClosed).toBe(true)
		emitter.detach()
	})

	it("unblocks drain backpressure when stdout emits finish and marks stdout closed", async () => {
		const { EventEmitter } = await import("events")
		const fakeStdout = Object.assign(new EventEmitter(), {
			destroyed: false,
			write: (_chunk: string, cb: (err?: Error | null) => void) => {
				setTimeout(() => {
					cb()
					fakeStdout.emit("finish")
				}, 10)
				return false
			},
		}) as unknown as NodeJS.WriteStream

		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout: fakeStdout })
		emitMessage(emitter, {
			ts: 875,
			type: "say",
			say: "text",
			partial: false,
			text: "backpressured finish payload",
		} as ClineMessage)

		await expect(emitter.flush()).resolves.toBeUndefined()
		expect((emitter as unknown as { stdoutClosed: boolean }).stdoutClosed).toBe(true)
	})

	it("surfaces non-EPIPE stdout errors in flush instead of swallowing them", async () => {
		const { EventEmitter } = await import("events")
		const ioError = Object.assign(new Error("input/output error"), { code: "EIO" })
		const fakeStdout = Object.assign(new EventEmitter(), {
			destroyed: false,
			write: (_chunk: string, cb: (err?: Error | null) => void) => {
				setTimeout(() => {
					fakeStdout.emit("error", ioError)
					cb()
				}, 10)
				return false
			},
		}) as unknown as NodeJS.WriteStream

		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout: fakeStdout })
		emitMessage(emitter, {
			ts: 890,
			type: "say",
			say: "text",
			partial: false,
			text: "backpressured eio payload",
		} as ClineMessage)

		await expect(emitter.flush()).rejects.toThrow("input/output error")
		emitter.detach()
	})

	it("waits for drain backpressure before resolving flush", async () => {
		let drained = false
		const stdout = new Writable({
			highWaterMark: 1,
			write(_chunk, _encoding, callback) {
				setTimeout(() => callback(), 20)
			},
		}) as unknown as NodeJS.WriteStream
		stdout.once("drain", () => {
			drained = true
		})

		const emitter = new JsonEventEmitter({ mode: "stream-json", stdout })
		emitMessage(emitter, {
			ts: 900,
			type: "say",
			say: "text",
			partial: false,
			text: "backpressure payload",
		} as ClineMessage)

		await emitter.flush()
		expect(drained).toBe(true)
	})
})
