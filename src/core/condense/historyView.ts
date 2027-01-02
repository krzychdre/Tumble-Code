import Anthropic from "@anthropic-ai/sdk"

import { findLast } from "@tumble-code/core/browser"

import { ApiMessage } from "../task-persistence/apiMessages"

/**
 * How many of the most-recent messages to keep RAW (verbatim) in the effective
 * history after a full condense, instead of collapsing to the summary alone.
 * ~3 native tool turns (assistant tool_use + user tool_result = 2 messages each),
 * i.e. the model's immediate working set. Keeping these intact lets work continue
 * seamlessly after a condense - the exact recent tool calls / results / decisions
 * survive, not just the lossy paraphrase.
 */
export const CONDENSE_KEEP_RECENT_MESSAGES = 6

/**
 * The recent raw tail is only kept when the since-last-summary region is at least
 * `CONDENSE_KEEP_RECENT_MESSAGES + CONDENSE_MIN_SUMMARIZED_MESSAGES` long, so that
 * summarizing the older prefix still yields a worthwhile reduction. On smaller
 * histories the classic fresh-start (summarize everything, no tail) is used.
 */
export const CONDENSE_MIN_SUMMARIZED_MESSAGES = 4

/**
 * Returns the list of all messages since the last summary message, including the summary.
 * Returns all messages if there is no summary.
 *
 * Note: Summary messages are always created with role: "user" (fresh-start model),
 * so the first message since the last summary is guaranteed to be a user message.
 */
export function getMessagesSinceLastSummary(messages: ApiMessage[]): ApiMessage[] {
	const lastSummaryIndexReverse = [...messages].reverse().findIndex((message) => message.isSummary)

	if (lastSummaryIndexReverse === -1) {
		return messages
	}

	const lastSummaryIndex = messages.length - lastSummaryIndexReverse - 1
	return messages.slice(lastSummaryIndex)
}

/** Collects `truncationId`s of active sliding-window truncation markers present in `messages`. */
function collectTruncationMarkerIds(messages: ApiMessage[]): Set<string> {
	const markerIds = new Set<string>()
	for (const msg of messages) {
		if (msg.isTruncationMarker && msg.truncationId) {
			markerIds.add(msg.truncationId)
		}
	}
	return markerIds
}

/**
 * True iff every visible `tool_result` block in `messages[boundary..]` has its matching
 * visible `tool_use` (same id) also within `messages[boundary..]`. Used to choose a
 * keep-boundary that does not split a tool pair (an orphaned tool_result in the
 * kept tail would be stripped by `getEffectiveApiHistory`).
 */
export function toolPairsSatisfiedFrom(messages: ApiMessage[], boundary: number): boolean {
	const markerIds = collectTruncationMarkerIds(messages)
	const isHidden = (msg: ApiMessage) => Boolean(msg.truncationParent && markerIds.has(msg.truncationParent))
	const toolUseIds = new Set<string>()
	for (let i = boundary; i < messages.length; i++) {
		const msg = messages[i]
		if (isHidden(msg)) {
			continue
		}
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "tool_use") {
					toolUseIds.add((block as Anthropic.Messages.ToolUseBlockParam).id)
				}
			}
		}
	}
	for (let i = boundary; i < messages.length; i++) {
		const msg = messages[i]
		if (isHidden(msg)) {
			continue
		}
		if (msg.role === "user" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (
					block.type === "tool_result" &&
					!toolUseIds.has((block as Anthropic.Messages.ToolResultBlockParam).tool_use_id)
				) {
					return false
				}
			}
		}
	}
	return true
}

/**
 * Computes the index into `messages` at which the recent RAW tail should start
 * when condensing (i.e. `messages[boundary..]` are kept verbatim and only
 * `messages[0..boundary)` are summarized/tagged). Returns `messages.length` to
 * signal "no tail - classic fresh start".
 *
 * Guarantees:
 * - Only keeps a tail when the since-last-summary region is large enough that
 *   summarizing the prefix is still worthwhile (the gate).
 * - The tail never reaches back to include a prior summary, so the new summary
 *   stays the last `isSummary` in the array (which `getEffectiveApiHistory` and
 *   `getMessagesSinceLastSummary` anchor on).
 * - The boundary NEVER splits a `tool_use`/`tool_result` pair. Two-direction
 *   search: first pull BACKWARD from `messages.length - keepRecent` (prefer
 *   keeping more raw messages), capped at `keepRecent*2` and floored so a
 *   pathological unpaired chain can't swallow the prefix. If the backward pull
 *   exhausts the cap without satisfying `toolPairsSatisfiedFrom`, fall FORWARD
 *   from the original position upward - the forward search always terminates
 *   because `boundary === messages.length` trivially satisfies (empty tail =
 *   classic fresh start, the safe degradation).
 *
 * Pure and deterministic; exported for direct unit testing.
 */
export function computeCondenseKeepBoundary(
	messages: ApiMessage[],
	keepRecent: number = CONDENSE_KEEP_RECENT_MESSAGES,
): number {
	const markerIds = collectTruncationMarkerIds(messages)
	const isHidden = (msg: ApiMessage) => Boolean(msg.truncationParent && markerIds.has(msg.truncationParent))

	const sinceLast = getMessagesSinceLastSummary(messages)
	const visibleSinceLastCount = sinceLast.reduce((count, msg) => count + (isHidden(msg) ? 0 : 1), 0)

	// Gate: too small to benefit → no tail.
	if (keepRecent <= 0 || visibleSinceLastCount < keepRecent + CONDENSE_MIN_SUMMARIZED_MESSAGES) {
		return messages.length
	}

	// Floor just past any prior summary at the start of the region, so the tail
	// can never contain an earlier summary.
	const sinceLastStart = messages.length - sinceLast.length
	const floor = sinceLast.length > 0 && sinceLast[0].isSummary ? sinceLastStart + 1 : sinceLastStart

	// Count only non-hidden (non-truncated) messages when locating the raw tail start
	// and the bounded backward snap limit.
	let initialBoundary = messages.length
	let visibleCount = 0
	for (let i = messages.length - 1; i >= floor; i--) {
		initialBoundary = i
		if (!isHidden(messages[i])) {
			visibleCount++
			if (visibleCount >= keepRecent) {
				break
			}
		}
	}

	let minBoundary = messages.length
	let maxVisibleCount = 0
	for (let i = messages.length - 1; i >= floor; i--) {
		minBoundary = i
		if (!isHidden(messages[i])) {
			maxVisibleCount++
			if (maxVisibleCount >= keepRecent * 2) {
				break
			}
		}
	}
	minBoundary = Math.max(floor, minBoundary)

	let boundary = initialBoundary
	while (boundary > minBoundary && !toolPairsSatisfiedFrom(messages, boundary)) {
		boundary--
	}

	// If the backward pull exhausted the cap without satisfying toolPairsSatisfiedFrom,
	// the current boundary still splits a pair. Fall FORWARD from the original position:
	// search upward for the first satisfying boundary. This always terminates because
	// boundary === messages.length trivially satisfies (empty tail = fresh start).
	if (!toolPairsSatisfiedFrom(messages, boundary)) {
		boundary = initialBoundary
		while (boundary < messages.length && !toolPairsSatisfiedFrom(messages, boundary)) {
			boundary++
		}
	}

	return Math.max(boundary, floor)
}

/**
 * Filters the API conversation history to get the "effective" messages to send to the API.
 *
 * Fresh Start Model:
 * - When a summary exists, return only messages from the summary onwards (fresh start)
 * - Messages with a condenseParent pointing to an existing summary are filtered out
 *
 * Messages with a truncationParent that points to an existing truncation marker are also filtered out,
 * as they have been hidden by sliding window truncation.
 *
 * This allows non-destructive condensing and truncation where messages are tagged but not deleted,
 * enabling accurate rewind operations while still sending condensed/truncated history to the API.
 *
 * @param messages - The full API conversation history including tagged messages
 * @returns The filtered history that should be sent to the API
 */
/**
 * Drops `tool_result` blocks whose matching `tool_use` is not present in `messages`.
 * Removes a user message completely when all of its content blocks were orphaned `tool_result`s.
 */
function filterOrphanToolResults(messages: ApiMessage[]): ApiMessage[] {
	const toolUseIds = new Set<string>()
	for (const msg of messages) {
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "tool_use" && (block as Anthropic.Messages.ToolUseBlockParam).id) {
					toolUseIds.add((block as Anthropic.Messages.ToolUseBlockParam).id)
				}
			}
		}
	}

	return messages
		.map((msg) => {
			if (msg.role === "user" && Array.isArray(msg.content)) {
				const filteredContent = msg.content.filter((block) => {
					if (block.type === "tool_result") {
						return toolUseIds.has((block as Anthropic.Messages.ToolResultBlockParam).tool_use_id)
					}
					return true
				})
				if (filteredContent.length === 0) {
					return null
				}
				if (filteredContent.length !== msg.content.length) {
					return { ...msg, content: filteredContent }
				}
			}
			return msg
		})
		.filter((msg): msg is ApiMessage => msg !== null)
}

export function getEffectiveApiHistory(messages: ApiMessage[]): ApiMessage[] {
	// Drop truncated messages FIRST so hidden tool_use blocks cannot shield orphan
	// tool_results, and hidden summaries cannot anchor the slice.
	const visible = withoutTruncated(messages)
	const lastSummary = findLast(visible, (msg) => msg.isSummary === true)

	if (lastSummary) {
		// Fresh start model: return only messages from the summary onwards
		const summaryIndex = visible.indexOf(lastSummary)
		return filterOrphanToolResults(visible.slice(summaryIndex))
	}

	// No summary: condenseParent tags are orphans of a summary deleted by a rewind, so those messages are active again.
	// Still filter orphan tool_results left behind when truncation hid their matching tool_use.
	return filterOrphanToolResults(visible)
}

/** Drops the messages whose sliding-window truncation marker is still in `messages`. */
export function withoutTruncated(messages: ApiMessage[]): ApiMessage[] {
	const markerIds = collectTruncationMarkerIds(messages)
	return messages.filter((msg) => !(msg.truncationParent && markerIds.has(msg.truncationParent)))
}

/**
 * Cleans up orphaned condenseParent and truncationParent references after a truncation operation (rewind/delete).
 * When a summary message or truncation marker is deleted, messages that were tagged with its ID
 * should have their parent reference cleared so they become active again.
 *
 * This function should be called after any operation that truncates the API history
 * to ensure messages are properly restored when their summary or truncation marker is deleted.
 *
 * @param messages - The API conversation history after truncation
 * @returns The cleaned history with orphaned condenseParent and truncationParent fields cleared
 */
export function cleanupAfterTruncation(messages: ApiMessage[]): ApiMessage[] {
	// Collect all condenseIds of summaries that still exist
	const existingSummaryIds = new Set<string>()
	// Collect all truncationIds of truncation markers that still exist
	const existingTruncationIds = new Set<string>()

	for (const msg of messages) {
		if (msg.isSummary && msg.condenseId) {
			existingSummaryIds.add(msg.condenseId)
		}
		if (msg.isTruncationMarker && msg.truncationId) {
			existingTruncationIds.add(msg.truncationId)
		}
	}

	// Clear orphaned parent references for messages whose summary or truncation marker was deleted
	return messages.map((msg) => {
		let needsUpdate = false

		// Check for orphaned condenseParent
		if (msg.condenseParent && !existingSummaryIds.has(msg.condenseParent)) {
			needsUpdate = true
		}

		// Check for orphaned truncationParent
		if (msg.truncationParent && !existingTruncationIds.has(msg.truncationParent)) {
			needsUpdate = true
		}

		if (needsUpdate) {
			// Create a new object without orphaned parent references
			const { condenseParent, truncationParent, ...rest } = msg
			const result: ApiMessage = rest as ApiMessage

			// Keep condenseParent if its summary still exists
			if (condenseParent && existingSummaryIds.has(condenseParent)) {
				result.condenseParent = condenseParent
			}

			// Keep truncationParent if its truncation marker still exists
			if (truncationParent && existingTruncationIds.has(truncationParent)) {
				result.truncationParent = truncationParent
			}

			return result
		}
		return msg
	})
}
