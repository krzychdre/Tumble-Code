// The deliveries stage (D11 step 2): how every consumer walks what the core
// posts, and which of those deliveries are news.

import type { ClineMessage, ExtensionMessage } from "@tumble-code/types"

import { DeliveryReader, deliveriesOf } from "../transcript-deliveries.js"

const say = (ts: number, text: string, partial = false): ClineMessage =>
	({ ts, type: "say", say: "text", text, partial }) as ClineMessage

const ask = (ts: number, kind: ClineMessage["ask"], text = ""): ClineMessage =>
	({ ts, type: "ask", ask: kind, text, partial: false }) as ClineMessage

const push = (...messages: ClineMessage[]): ExtensionMessage =>
	({ type: "state", state: { clineMessages: messages.map((m) => ({ ...m })) } }) as unknown as ExtensionMessage

const update = (message: ClineMessage): ExtensionMessage =>
	({ type: "messageUpdated", clineMessage: { ...message } }) as ExtensionMessage

const summary = (deliveries: ReturnType<DeliveryReader["read"]>) =>
	deliveries.map((d) => ({
		ts: d.message.ts,
		text: d.message.text,
		isLast: d.isLast,
		update: d.update,
		history: d.history,
	}))

describe("deliveriesOf", () => {
	it("walks every message of a state push in order and marks the last one", () => {
		expect(deliveriesOf(push(say(1, "a"), say(2, "b"), say(3, "c"))).map((d) => [d.message.ts, d.isLast])).toEqual([
			[1, false],
			[2, false],
			[3, true],
		])
	})

	it("delivers a messageUpdated as the last message", () => {
		expect(deliveriesOf(update(say(7, "x"))).map((d) => [d.message.ts, d.isLast])).toEqual([[7, true]])
	})

	it("delivers nothing for other messages or a push without messages", () => {
		expect(deliveriesOf({ type: "modes", modes: [] } as unknown as ExtensionMessage)).toEqual([])
		expect(deliveriesOf({ type: "state", state: { mode: "code" } } as unknown as ExtensionMessage)).toEqual([])
	})
})

describe("DeliveryReader", () => {
	it("delivers every new message of a push, not only the last one", () => {
		const reader = new DeliveryReader()
		reader.read(push(say(1, "prompt")))

		expect(summary(reader.read(push(say(1, "prompt"), say(2, "first"), say(3, "second"))))).toEqual([
			{ ts: 2, text: "first", isLast: false, update: false, history: false },
			{ ts: 3, text: "second", isLast: true, update: false, history: false },
		])
	})

	it("drops a pure replay: same ts, same text, same partial flag", () => {
		const reader = new DeliveryReader()
		reader.read(push(say(1, "prompt"), say(2, "Dzi", true)))

		expect(reader.read(push(say(1, "prompt"), say(2, "Dzi", true)))).toEqual([])
	})

	it("delivers a changed text or a finalization under the same ts", () => {
		const reader = new DeliveryReader()
		reader.read(push(say(1, "Hel", true)))

		expect(summary(reader.read(update(say(1, "Hello", true))))).toEqual([
			{ ts: 1, text: "Hello", isLast: true, update: true, history: false },
		])
		expect(reader.read(update(say(1, "Hello", false))).map((d) => d.message.partial)).toEqual([false])
		// The push that follows carries what the update already delivered.
		expect(reader.read(push(say(1, "Hello", false)))).toEqual([])
	})

	it("delivers a price written into api_req_started in place", () => {
		const reader = new DeliveryReader()
		const started = { ts: 2, type: "say", say: "api_req_started", text: '{"request":"r"}' } as ClineMessage
		reader.read(push(started))

		const priced = { ...started, text: '{"request":"r","cost":0.5}' }
		expect(reader.read(push(priced)).map((d) => d.message.text)).toEqual([priced.text])
	})

	it("delivers a condensing cost written in place, which is not in the text", () => {
		const reader = new DeliveryReader()
		const condense = { ts: 3, type: "say", say: "condense_context", text: "" } as ClineMessage
		reader.read(push(condense))

		const priced = {
			...condense,
			contextCondense: { cost: 0.1, prevContextTokens: 10, newContextTokens: 5, summary: "" },
		}
		expect(reader.read(push(priced as ClineMessage))).toHaveLength(1)
	})

	it("marks a resumed task's history until the push that ends with the resume ask", () => {
		const reader = new DeliveryReader()
		reader.beginHistoryReplay()

		const history = [say(1, "Old prompt"), say(2, "Old answer.")]
		expect(summary(reader.read(push(...history))).map((d) => d.history)).toEqual([true, true])
		expect(summary(reader.read(push(...history, ask(3, "resume_task"))))).toEqual([
			{ ts: 3, text: "", isLast: true, update: false, history: true },
		])
		// From here on the task continues: news again.
		expect(summary(reader.read(push(...history, ask(3, "resume_task"), say(4, "New answer."))))).toEqual([
			{ ts: 4, text: "New answer.", isLast: true, update: false, history: false },
		])
	})

	it("ends the history at a resume ask that already closes the history push", () => {
		const reader = new DeliveryReader()
		reader.beginHistoryReplay()

		expect(
			summary(reader.read(push(say(1, "Old"), ask(2, "resume_completed_task")))).map((d) => d.history),
		).toEqual([true, true])
		expect(summary(reader.read(update(say(3, "New")))).map((d) => d.history)).toEqual([false])
	})

	it("forgets messages that left the transcript (a new task starts from scratch)", () => {
		const reader = new DeliveryReader()
		reader.read(push(say(1, "same text")))
		reader.read(push())

		expect(reader.read(push(say(1, "same text")))).toHaveLength(1)
	})

	it("reset forgets what was delivered and ends a history replay", () => {
		const reader = new DeliveryReader()
		reader.beginHistoryReplay()
		reader.read(push(say(1, "a")))
		reader.reset()

		expect(summary(reader.read(push(say(1, "a"))))).toEqual([
			{ ts: 1, text: "a", isLast: true, update: false, history: false },
		])
	})

	// D11 step 4: the reader also keeps the transcript, which replaced the
	// client's StateStore (agent loop state, the JSON cost).
	it("keeps the transcript: a push replaces it, an update replaces in place or appends", () => {
		const reader = new DeliveryReader()
		const texts = () => reader.transcript.map((m) => `${m.ts}:${m.text}`)

		expect(reader.hasTranscript).toBe(false)
		expect(reader.transcript).toEqual([])

		reader.read(push(say(1, "a"), say(2, "b", true)))
		reader.read(update(say(2, "bee")))
		reader.read(update(say(3, "c")))
		// An update that changes nothing leaves the transcript as it is.
		reader.read(update(say(3, "c")))

		expect(reader.hasTranscript).toBe(true)
		expect(texts()).toEqual(["1:a", "2:bee", "3:c"])

		reader.read(push(say(9, "new task")))
		expect(texts()).toEqual(["9:new task"])

		reader.read({ type: "state", state: {} } as unknown as ExtensionMessage)
		expect(texts()).toEqual(["9:new task"])

		reader.reset()
		expect(reader.hasTranscript).toBe(false)
		expect(reader.transcript).toEqual([])
	})

	it("stores hashes instead of raw text and reasoning for finalized messages", () => {
		const reader = new DeliveryReader()
		const longText = "x".repeat(4096)
		const longReasoning = "r".repeat(2048)

		reader.read(push({ ts: 1, type: "say", say: "text", text: longText, reasoning: longReasoning, partial: false }))

		const delivered = (
			reader as unknown as { delivered: Map<number, { text?: string; reasoning?: string; textHash?: string }> }
		).delivered
		const entry = delivered.get(1)
		expect(entry?.text).toBeUndefined()
		expect(entry?.reasoning).toBeUndefined()
		expect(entry?.textHash).toBeTruthy()

		// Identical replay is still suppressed.
		expect(
			reader.read(
				push({ ts: 1, type: "say", say: "text", text: longText, reasoning: longReasoning, partial: false }),
			),
		).toEqual([])

		// A same-length modification is still detected.
		const changed = `${"x".repeat(4095)}y`
		expect(
			reader.read(
				push({ ts: 1, type: "say", say: "text", text: changed, reasoning: longReasoning, partial: false }),
			),
		).toHaveLength(1)
	})

	it("reuses cached finalized content for unchanged references and does not mutate push arrays", () => {
		const reader = new DeliveryReader()
		const m1 = say(1, "hello")
		const m2 = say(2, "world", true)
		const originalPush = [m1, m2]
		const statePush = { type: "state", state: { clineMessages: originalPush } } as unknown as ExtensionMessage

		expect(reader.read(statePush)).toHaveLength(2)
		const firstDelivered = (reader as unknown as { delivered: Map<number, object> }).delivered.get(1)
		expect(reader.read(statePush)).toEqual([])
		const secondDelivered = (reader as unknown as { delivered: Map<number, object> }).delivered.get(1)
		expect(secondDelivered).toBe(firstDelivered)

		// Updating a partial updates reader.transcript without mutating originalPush.
		const m2Updated = say(2, "world!", true)
		reader.read({ type: "messageUpdated", clineMessage: m2Updated } as ExtensionMessage)
		expect(originalPush[1]).toBe(m2)
		expect(reader.transcript[1]).toBe(m2Updated)
		const ownedRef = reader.transcript
		const m2More = say(2, "world!!", true)
		reader.read({ type: "messageUpdated", clineMessage: m2More } as ExtensionMessage)
		expect(reader.transcript).toBe(ownedRef)
		expect(reader.transcript[1]).toBe(m2More)
	})

	it("detects equal-length in-place mutation of a finalized api_req_started message", () => {
		const reader = new DeliveryReader()
		const apiMsg: ClineMessage = {
			ts: 10,
			type: "say",
			say: "api_req_started",
			text: '{"cost":0.10}',
			partial: false,
		}
		const statePush = { type: "state", state: { clineMessages: [apiMsg] } } as unknown as ExtensionMessage

		expect(reader.read(statePush)).toHaveLength(1)
		expect(reader.read(statePush)).toEqual([])

		// Mutate message.text in place with the exact same string length.
		apiMsg.text = '{"cost":0.25}'
		const news = reader.read({ type: "messageUpdated", clineMessage: apiMsg } as ExtensionMessage)
		expect(news).toHaveLength(1)
		expect(news[0]!.message.text).toBe('{"cost":0.25}')
	})
})
