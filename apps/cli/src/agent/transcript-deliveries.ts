/**
 * Transcript deliveries: the first stage of reading the extension's messages
 * (D11, one event stream in the CLI).
 *
 * The CLI view never takes the single-message post, so the core delivers
 * every NEW message as a "state" push carrying the WHOLE clineMessages array,
 * and every change of an existing message (a partial growing, a partial
 * finalized in place, a price written into api_req_started) as a
 * "messageUpdated" carrying that one message. Every push therefore delivers
 * every old message again.
 *
 * Two readers are built on this stage:
 *
 * - `deliveriesOf` walks a push or an update into one delivery per message,
 *   in order, the last one of the push marked. The transcript reducer's rows
 *   stage (the TUI and print mode) reads it; its rules decide per message with
 *   the transcript it shows (whether a row exists and is still partial, whether
 *   a turn is running), and some of them need the replays too (see
 *   `reduceSay`), so it gets every delivery.
 * - `DeliveryReader` keeps what each ts looked like when it was last
 *   delivered and hands out only the news: a message the first time it
 *   arrives, and again only when it changed. It also marks a resumed task's
 *   history, which arrives as news but happened before this run. The client
 *   publishes its output as the `delivery` event; the JSON output reads it
 *   (with the message's ts as the event id, its protocol) and so does the
 *   `--exit-on-error` hook. It also keeps the transcript itself (the
 *   client's copy of the task's messages): the agent loop state is read from
 *   it, and so is the JSON result's cost.
 *
 * Before this stage those two read only the LAST message of each push, so a
 * message that was not the last one of the push that brought it, and was never
 * updated afterwards, was never seen, and a resumed task emitted whatever
 * message happened to end its history.
 */

import { createHash } from "crypto"

import type { ClineMessage, ExtensionMessage } from "@tumble-code/types"

/** One message as the extension delivered it. */
export interface Delivery {
	readonly message: ClineMessage
	/** The message is the last one of the transcript it arrived in (always true for messageUpdated). */
	readonly isLast: boolean
	/** It arrived as a messageUpdated, not in a state push. */
	readonly update: boolean
}

/** A delivery that is news: its message is new, or changed since it was last delivered. */
export interface MessageDelivery extends Delivery {
	/**
	 * It belongs to a resumed task's history: it happened before this run and
	 * is shown by nobody who only follows what the task does now.
	 */
	readonly history: boolean
}

/** Every message a state push or a messageUpdated carries, in order. */
export function deliveriesOf(message: ExtensionMessage): Delivery[] {
	if (message.type === "state") {
		const messages = message.state?.clineMessages ?? []

		return messages.map((clineMessage, index) => ({
			message: clineMessage,
			isLast: index === messages.length - 1,
			update: false,
		}))
	}

	if (message.type === "messageUpdated" && message.clineMessage) {
		return [{ message: message.clineMessage, isLast: true, update: true }]
	}

	return []
}

/**
 * What a delivery can change in place, as consumers read it: the text (a
 * stream growing, a price in api_req_started), the partial flag, the
 * reasoning, and a condensing cost (not in the text).
 *
 * Active partials retain raw strings to avoid re-hashing growing chunks on
 * every update; finalized messages retain only lengths and SHA-256 digests so
 * long sessions do not pin full message bodies in this map (PERF-W12).
 */
interface DeliveredContent {
	partial: boolean
	condenseCost: number | undefined
	text?: string
	reasoning?: string
	textLength?: number
	textHash?: string
	reasoningLength?: number
	reasoningHash?: string
}

function hashString(value: string): string {
	return createHash("sha256").update(value).digest("base64url")
}

interface CachedFinalizedContent {
	content: DeliveredContent
	text: string | undefined
	reasoning: string | undefined
}

const finalizedContentCache = new WeakMap<ClineMessage, CachedFinalizedContent>()

function contentOf(message: ClineMessage): DeliveredContent {
	const partial = message.partial === true
	const condenseCost = message.contextCondense?.cost
	if (partial) {
		return {
			partial: true,
			text: message.text,
			reasoning: message.reasoning,
			condenseCost,
		}
	}
	const cached = finalizedContentCache.get(message)
	if (
		cached &&
		cached.content.condenseCost === condenseCost &&
		cached.text === message.text &&
		cached.reasoning === message.reasoning
	) {
		return cached.content
	}
	const computed: DeliveredContent = {
		partial: false,
		textLength: message.text?.length,
		textHash: message.text !== undefined ? hashString(message.text) : undefined,
		reasoningLength: message.reasoning?.length,
		reasoningHash: message.reasoning !== undefined ? hashString(message.reasoning) : undefined,
		condenseCost,
	}
	finalizedContentCache.set(message, {
		content: computed,
		text: message.text,
		reasoning: message.reasoning,
	})
	return computed
}

function sameContent(a: DeliveredContent, b: DeliveredContent): boolean {
	if (a.partial !== b.partial || a.condenseCost !== b.condenseCost) {
		return false
	}
	if (a.partial) {
		return a.text === b.text && a.reasoning === b.reasoning
	}
	return (
		a.textLength === b.textLength &&
		a.reasoningLength === b.reasoningLength &&
		a.textHash === b.textHash &&
		a.reasoningHash === b.reasoningHash
	)
}

function isResumeAsk(message: ClineMessage): boolean {
	return (
		message.type === "ask" &&
		message.partial !== true &&
		(message.ask === "resume_task" || message.ask === "resume_completed_task")
	)
}

export class DeliveryReader {
	/** What each ts of the current transcript looked like when it was last delivered. */
	private delivered = new Map<number, DeliveredContent>()
	private historyReplay = false
	/**
	 * The current transcript: copied once on first in-place update so we never
	 * mutate a caller's state-push array, then updated in O(1) via `indexByTs`.
	 */
	private current: ClineMessage[] | undefined
	private currentOwned = false
	private indexByTs = new Map<number, number>()

	/** The current transcript (empty before anything arrived). */
	get transcript(): ClineMessage[] {
		return this.current ?? []
	}

	/** Whether a push or an update has arrived (a transcript exists, possibly empty). */
	get hasTranscript(): boolean {
		return this.current !== undefined
	}

	/**
	 * A task is being resumed: what arrives from now on up to and including
	 * the push that ends with its resume ask is the task's history.
	 */
	beginHistoryReplay(): void {
		this.historyReplay = true
	}

	/** Forget everything (the client starts from scratch). */
	reset(): void {
		this.delivered = new Map()
		this.historyReplay = false
		this.current = undefined
		this.currentOwned = false
		this.indexByTs = new Map()
	}

	private applyUpdate(message: ClineMessage): void {
		if (!this.current) {
			this.current = [message]
			this.currentOwned = true
			this.indexByTs = new Map([[message.ts, 0]])
			return
		}
		if (!this.currentOwned) {
			this.current = this.current.slice()
			this.currentOwned = true
		}
		const existingIndex = this.indexByTs.get(message.ts)
		if (existingIndex !== undefined) {
			this.current[existingIndex] = message
		} else {
			this.indexByTs.set(message.ts, this.current.length)
			this.current.push(message)
		}
	}

	/** The news in one extension message, in order. */
	read(message: ExtensionMessage): MessageDelivery[] {
		const deliveries = deliveriesOf(message)
		// A push carries the whole transcript (an empty one too, once a task is
		// cleared): remember exactly its messages, so a message that left it (a
		// new task, a deleted request) is not remembered forever.
		const isPush = message.type === "state" && Array.isArray(message.state?.clineMessages)

		if (!isPush && deliveries.length === 0) {
			return []
		}

		const previous = this.delivered
		const next = isPush ? new Map<number, DeliveredContent>() : previous
		const nextIndex = isPush ? new Map<number, number>() : undefined
		const history = this.historyReplay
		const news: MessageDelivery[] = []

		for (let i = 0; i < deliveries.length; i++) {
			const delivery = deliveries[i]!
			const content = contentOf(delivery.message)
			const before = previous.get(delivery.message.ts)
			next.set(delivery.message.ts, content)
			if (nextIndex && !nextIndex.has(delivery.message.ts)) {
				nextIndex.set(delivery.message.ts, i)
			}

			if (before && sameContent(before, content)) {
				continue
			}

			news.push({ ...delivery, history })
		}

		this.delivered = next
		if (isPush) {
			this.current = message.state?.clineMessages ?? []
			this.currentOwned = false
			this.indexByTs = nextIndex!
		} else {
			this.applyUpdate(deliveries[0]!.message)
		}

		// The resumed task asks its resume ask once its history is loaded; the
		// push that ends with it closes the history (the ask included: it only
		// asks whether to go on). A stale resume ask at the end of the history
		// push closes it too, which is right: everything older is in that push.
		const last = deliveries[deliveries.length - 1]

		if (history && isPush && last && isResumeAsk(last.message)) {
			this.historyReplay = false
		}

		return news
	}
}
