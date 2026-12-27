/**
 * Invocation identity for `ask: "tool"` approval messages.
 *
 * Every askApproval-using tool streams in two phases:
 *  - `handlePartial` emits a placeholder card while the tool call streams.
 *  - `requestApproval` / `execute` emits the COMPLETE card.
 *
 * A streaming race can finalize the placeholder (`partial: true -> false`)
 * before the complete `ask(..., false)` runs. The finalized-duplicate dedup in
 * TaskAskSay must then reuse that placeholder instead of appending a second
 * card. A raw text comparison fails for tools whose placeholder and complete
 * payloads differ (read_file adds reason/content/startLine; search_files swaps
 * content:"" for results; etc.).
 *
 * The discriminator must be invocation-precise: it must reuse the placeholder
 * of THE SAME tool invocation, but it must NEVER merge two DIFFERENT
 * invocations - even when their tool, path and range are identical - or a
 * second legitimate read would be silently hidden.
 *
 * The native tool-call id (`tool_use.id`) is the unique, stable identity of an
 * invocation. When a tool stamps it into both its placeholder and its complete
 * `ask:"tool"` payload (as `toolCallId`), the two cards of one invocation share
 * that id and two invocations never do. Tools that do not stamp it fall back to
 * exact-text comparison (the prior behavior), so this is purely additive.
 */

/**
 * Extract the `toolCallId` stamped on an `ask:"tool"` payload string.
 * Returns undefined when the text is not a parseable object, is not a tool
 * payload, or carries no `toolCallId`.
 */
export function getToolCallId(text: string | undefined): string | undefined {
	if (!text) {
		return undefined
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		return undefined
	}

	if (!parsed || typeof parsed !== "object") {
		return undefined
	}

	const record = parsed as Record<string, unknown>
	if (typeof record.tool !== "string") {
		return undefined
	}

	return typeof record.toolCallId === "string" && record.toolCallId.length > 0 ? record.toolCallId : undefined
}

/** Minimal shape of a clineMessage needed to match an ask:"tool" by id. */
interface ToolAskCandidate {
	type: "ask" | "say"
	ask?: string
	text?: string
}

/**
 * How far back from the tail to look for a tool placeholder. The placeholder
 * is created in the same streaming turn as its complete card, so a small
 * window is sufficient and keeps the scan O(1) regardless of history size.
 */
const TOOL_ASK_LOOKBACK = 50

/**
 * Find the index of the most recent `ask:"tool"` message whose payload carries
 * `toolCallId`, scanning backward from the tail within a bounded window.
 *
 * This makes the streaming placeholder -> complete card transition driven by
 * tool identity rather than tail adjacency: an intervening say (checkpoint,
 * text, reasoning) emitted between handlePartial and execute() can no longer
 * orphan the placeholder. Returns -1 when no match is found or `toolCallId`
 * is empty.
 */
export function findToolAskIndexByCallId(
	messages: readonly ToolAskCandidate[],
	toolCallId: string | undefined,
): number {
	if (!toolCallId) {
		return -1
	}

	const start = messages.length - 1
	const end = Math.max(0, messages.length - TOOL_ASK_LOOKBACK)

	for (let i = start; i >= end; i--) {
		const message = messages[i]
		if (message.type === "ask" && message.ask === "tool" && getToolCallId(message.text) === toolCallId) {
			return i
		}
	}

	return -1
}

/** Minimal shape of a clineMessage needed to resolve an ask upsert transition. */
interface AskTransitionCandidate extends ToolAskCandidate {
	partial?: boolean
}

type AskMessageTransition =
	| { kind: "update_partial"; index: number; reason: string }
	| { kind: "insert_partial"; reason: string }
	| { kind: "finalize_existing"; index: number }
	| { kind: "insert_complete" }

/**
 * Pure transition resolver for `TaskAskSay.ask`: decides whether an incoming ask
 * updates an existing partial message, inserts a new partial placeholder,
 * finalizes an existing partial or already-finalized duplicate, or appends a
 * new complete message.
 *
 * For `ask:"tool"`, a tool-call id stamped on the payload matches its placeholder
 * anywhere within `TOOL_ASK_LOOKBACK` messages (so an intervening `say` between
 * `handlePartial` and `execute()` cannot orphan the placeholder). Tail-based
 * partial and finalized-duplicate checks remain as the fallback for asks without
 * an id.
 */
export function resolveAskMessageTransition(
	messages: readonly AskTransitionCandidate[],
	type: string,
	text: string | undefined,
	partial: boolean | undefined,
): AskMessageTransition {
	if (partial === undefined) {
		return { kind: "insert_complete" }
	}

	const lastMessage = messages.at(-1)
	const trackedToolAskIndex = type === "tool" ? findToolAskIndexByCallId(messages, getToolCallId(text)) : -1
	const isUpdatingPreviousPartial =
		!!lastMessage && lastMessage.partial === true && lastMessage.type === "ask" && lastMessage.ask === type

	if (partial) {
		if (trackedToolAskIndex !== -1) {
			return {
				kind: "update_partial",
				index: trackedToolAskIndex,
				reason: "updating existing partial (by tool-call id)",
			}
		}
		if (isUpdatingPreviousPartial) {
			return {
				kind: "update_partial",
				index: messages.length - 1,
				reason: "updating existing partial",
			}
		}
		return { kind: "insert_partial", reason: "new partial" }
	}

	// Dedup: if the tail is already a finalized ask of the same type, treat this
	// call as a re-ask on the existing message instead of appending. This catches
	// a race where some upstream path finalizes the partial (partial=true ->
	// partial=false) before the second ask(text, false) reaches this code.
	// Without dedup, the second call falls through to the "new and complete
	// message" branch and creates a duplicate UI card whose ts diverges from
	// task.lastMessageTs — breaking executionId-based status routing for tools
	// like execute_command (see
	// ai_plans/archive/2026-05/2026-05-15_21-16_fix-duplicate-execute-command-cards.md).
	//
	// For ask:"tool" the placeholder emitted by a tool's handlePartial and the
	// complete payload emitted by its requestApproval differ in text, so a raw
	// text comparison misses the duplicate. When either side carries a native
	// toolCallId, merge only when both ids are present and equal; otherwise fall
	// back to exact-text comparison.
	const tailIsFinalizedSameTypeAsk =
		!!lastMessage && lastMessage.partial !== true && lastMessage.type === "ask" && lastMessage.ask === type

	let isAlreadyFinalizedDuplicate = false
	if (tailIsFinalizedSameTypeAsk) {
		const tailToolCallId = type === "tool" ? getToolCallId(lastMessage.text) : undefined
		const newToolCallId = type === "tool" ? getToolCallId(text) : undefined

		if (tailToolCallId !== undefined || newToolCallId !== undefined) {
			isAlreadyFinalizedDuplicate = tailToolCallId !== undefined && tailToolCallId === newToolCallId
		} else {
			isAlreadyFinalizedDuplicate = (lastMessage.text ?? "") === (text ?? "")
		}
	}

	// Prefer the identity-matched message (found by tool-call id anywhere in
	// history) over the tail.
	if (trackedToolAskIndex !== -1) {
		return { kind: "finalize_existing", index: trackedToolAskIndex }
	}
	if (lastMessage && (isUpdatingPreviousPartial || isAlreadyFinalizedDuplicate)) {
		return { kind: "finalize_existing", index: messages.length - 1 }
	}
	return { kind: "insert_complete" }
}
