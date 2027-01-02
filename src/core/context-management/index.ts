import { Anthropic } from "@anthropic-ai/sdk"
import crypto from "crypto"

import { TelemetryService } from "@tumble-code/telemetry"

import { ApiHandler, ApiHandlerCreateMessageMetadata } from "../../api"
import { summarizeConversation, SummarizeResponse } from "../condense"
import type { ArtifactStore } from "../artifacts/ArtifactStore"
import { ApiMessage } from "../task-persistence/apiMessages"
import { TelemetryEventName } from "@tumble-code/types"
import { RooIgnoreController } from "../ignore/RooIgnoreController"
import { TOKEN_BUFFER_PERCENTAGE } from "./contextAllowance"
import { resolveCondenseThreshold } from "./preCondensePrune"
import { planContextManagementAction } from "./planContextAction"
import { buildContextLedger, type ContextLedger } from "./ledger"
import { runMicrocompactStage, runPreCondensePruneStage, runPruneStage, runTruncationStage } from "./stages"

export { resolveCondenseThreshold }

/**
 * Context Management
 *
 * This module provides Context Management for conversations, combining:
 * - Intelligent condensation of prior messages when approaching configured thresholds
 * - Sliding window truncation as a fallback when necessary
 *
 * Behavior and exports are preserved exactly from the previous sliding-window implementation.
 */

export { TOKEN_BUFFER_PERCENTAGE }

/**
 * Counts tokens for user content using the provider's token counting implementation.
 *
 * @param {Array<Anthropic.Messages.ContentBlockParam>} content - The content to count tokens for
 * @param {ApiHandler} apiHandler - The API handler to use for token counting
 * @returns {Promise<number>} A promise resolving to the token count
 */
export async function estimateTokenCount(
	content: Array<Anthropic.Messages.ContentBlockParam>,
	apiHandler: ApiHandler,
): Promise<number> {
	if (!content || content.length === 0) return 0
	return apiHandler.countTokens(content)
}

/**
 * Result of truncation operation, includes the truncation ID for UI events.
 */
export type TruncationResult = {
	messages: ApiMessage[]
	truncationId: string
	messagesRemoved: number
}

/**
 * Truncates a conversation by tagging messages as hidden instead of removing them.
 *
 * The first message is always retained, and a specified fraction (rounded to an even number)
 * of messages from the beginning (excluding the first) is tagged with truncationParent.
 * A truncation marker is inserted to track where truncation occurred.
 *
 * This implements non-destructive sliding window truncation, allowing messages to be
 * restored if the user rewinds past the truncation point.
 *
 * @param {ApiMessage[]} messages - The conversation messages.
 * @param {number} fracToRemove - The fraction (between 0 and 1) of messages (excluding the first) to hide.
 * @param {string} taskId - The task ID for the conversation, used for telemetry
 * @returns {TruncationResult} Object containing the tagged messages, truncation ID, and count of messages removed.
 */
/**
 * Returns true when hiding `visibleIndices[1..removeCount]` would orphan a `tool_result`
 * in the kept visible suffix whose matching `tool_use` is inside the truncated range.
 */
function wouldSplitToolPair(messages: ApiMessage[], visibleIndices: number[], removeCount: number): boolean {
	const truncatedToolUseIds = new Set<string>()
	for (let i = 1; i <= removeCount; i++) {
		const msg = messages[visibleIndices[i]]
		if (msg?.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "tool_use" && (block as Anthropic.Messages.ToolUseBlockParam).id) {
					truncatedToolUseIds.add((block as Anthropic.Messages.ToolUseBlockParam).id)
				}
			}
		}
	}
	if (truncatedToolUseIds.size === 0) {
		return false
	}
	for (let i = removeCount + 1; i < visibleIndices.length; i++) {
		const msg = messages[visibleIndices[i]]
		if (msg?.role === "user" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (
					block.type === "tool_result" &&
					truncatedToolUseIds.has((block as Anthropic.Messages.ToolResultBlockParam).tool_use_id)
				) {
					return true
				}
			}
		}
	}
	return false
}

export function truncateConversation(messages: ApiMessage[], fracToRemove: number, taskId: string): TruncationResult {
	TelemetryService.instance.capture(TelemetryEventName.SLIDING_WINDOW_TRUNCATION, { taskId })

	const truncationId = crypto.randomUUID()

	// Filter to only visible messages (those not already truncated)
	// We need to track original indices to correctly tag messages in the full array
	const visibleIndices: number[] = []
	messages.forEach((msg, index) => {
		if (!msg.truncationParent && !msg.isTruncationMarker) {
			visibleIndices.push(index)
		}
	})

	// Calculate how many visible messages to truncate (excluding first visible message)
	const visibleCount = visibleIndices.length
	const rawMessagesToRemove = Math.floor((visibleCount - 1) * fracToRemove)
	const initialMessagesToRemove = rawMessagesToRemove - (rawMessagesToRemove % 2)

	if (initialMessagesToRemove <= 0) {
		// Nothing to truncate
		return {
			messages,
			truncationId,
			messagesRemoved: 0,
		}
	}

	// Snap the cut boundary so we never split an assistant(tool_use) / user(tool_result) pair.
	// Prefer pulling backward (keeping more context); if that reaches 0, push forward.
	let messagesToRemove = initialMessagesToRemove
	while (messagesToRemove > 0 && wouldSplitToolPair(messages, visibleIndices, messagesToRemove)) {
		messagesToRemove--
	}
	if (messagesToRemove === 0) {
		messagesToRemove = initialMessagesToRemove + 1
		while (messagesToRemove < visibleCount && wouldSplitToolPair(messages, visibleIndices, messagesToRemove)) {
			messagesToRemove++
		}
	}
	if (messagesToRemove <= 0 || messagesToRemove >= visibleCount) {
		return {
			messages,
			truncationId,
			messagesRemoved: 0,
		}
	}

	// Get the indices of visible messages to truncate (skip first visible, take next N)
	const indicesToTruncate = new Set(visibleIndices.slice(1, messagesToRemove + 1))

	// Tag messages that are being "truncated" (hidden from API calls)
	const taggedMessages = messages.map((msg, index) => {
		if (indicesToTruncate.has(index)) {
			return { ...msg, truncationParent: truncationId }
		}
		return msg
	})

	// If all visible messages except the first are truncated, insert marker at the end
	const firstKeptVisibleIndex = visibleIndices[messagesToRemove + 1] ?? taggedMessages.length
	const nextVisibleMsg = firstKeptVisibleIndex < messages.length ? messages[firstKeptVisibleIndex] : undefined
	// Find the immediately preceding non-hidden message (including an active truncation marker)
	// so repeated truncations stay role-consistent.
	let prevVisibleMsg: ApiMessage | undefined = messages[visibleIndices[0]]
	for (let i = firstKeptVisibleIndex - 1; i >= 0; i--) {
		const candidate = taggedMessages[i]
		if (!candidate.truncationParent) {
			prevVisibleMsg = candidate
			break
		}
	}

	// Preserve alternation: only emit an assistant marker when prev is user and next is either
	// user or absent (end of history). When prev is user and next is assistant (the default
	// even-removal case), keep role "user" so assistant turns are not placed back-to-back.
	const markerRole: ApiMessage["role"] =
		prevVisibleMsg?.role === "user" && (nextVisibleMsg?.role === "user" || !nextVisibleMsg) ? "assistant" : "user"

	// Insert truncation marker at the actual boundary (between last truncated and first kept)
	const firstKeptTs = messages[firstKeptVisibleIndex]?.ts ?? Date.now()
	const truncationMarker: ApiMessage = {
		role: markerRole,
		content: `[Sliding window truncation: ${messagesToRemove} messages hidden to reduce context]`,
		ts: firstKeptTs - 1,
		isTruncationMarker: true,
		truncationId,
	}

	// Insert marker at the boundary position
	// Find where to insert: right before the first kept visible message
	const insertPosition = firstKeptVisibleIndex
	const result = [
		...taggedMessages.slice(0, insertPosition),
		truncationMarker,
		...taggedMessages.slice(insertPosition),
	]

	return {
		messages: result,
		truncationId,
		messagesRemoved: messagesToRemove,
	}
}

/**
 * Context Management: Conditionally manages the conversation context when approaching limits.
 *
 * Attempts intelligent condensation of prior messages when thresholds are reached.
 * Falls back to sliding window truncation if condensation is unavailable or fails.
 *
 * @param {ContextManagementOptions} options - The options for truncation/condensation
 * @returns {Promise<ApiMessage[]>} The original, condensed, or truncated conversation messages.
 */

export type ContextManagementOptions = {
	messages: ApiMessage[]
	totalTokens: number
	/**
	 * Tokens of the last message, when the caller already counted them with
	 * `apiHandler` (TaskApiLoop does, for the threshold check). Counted here
	 * otherwise (API P4: the last message used to be counted twice per request).
	 */
	lastMessageTokens?: number
	contextWindow: number
	maxTokens?: number | null
	apiHandler: ApiHandler
	autoCondenseContext: boolean
	autoCondenseContextPercent: number
	systemPrompt: string
	taskId: string
	customCondensingPrompt?: string
	profileThresholds: Record<string, number>
	currentProfileId: string
	/** Optional metadata to pass through to the condensing API call (tools, taskId, etc.) */
	metadata?: ApiHandlerCreateMessageMetadata
	/** Optional environment details string to include in the condensed summary */
	environmentDetails?: string
	/** Optional array of file paths read by Roo during the task (will be folded via tree-sitter) */
	filesReadByRoo?: string[]
	/** Optional current working directory for resolving file paths (required if filesReadByRoo is provided) */
	cwd?: string
	/** Optional controller for file access validation */
	rooIgnoreController?: RooIgnoreController
	/**
	 * When true, the auto-condense circuit breaker is tripped (too many
	 * consecutive futile condense attempts): skip the expensive condense step and
	 * fall through to the cheap microcompaction pre-pass and the reliable
	 * sliding-window truncation fallback. Microcompaction and truncation are never
	 * gated by this — only the LLM summary is.
	 */
	condenseCircuitOpen?: boolean
	/**
	 * What the PREVIOUS request's microcompaction stripped at send time: the `tool_use_id`s
	 * of cleared tool results and the `reasoningTrimKey`s of trimmed reasoning blocks.
	 * Carried forward so the selection can only grow: a set that shrank between turns
	 * would move the first byte differing from the last request backwards and throw away
	 * the provider's prompt cache from that point on.
	 */
	previouslyClearedIds?: ReadonlySet<string>
	/**
	 * Shorten the reasoning of old assistant turns in the pre-pass, before any tool result is
	 * cleared (setting `openAiTrimOldReasoning`, gated by `shouldTrimOldReasoning`). Default
	 * false: the pre-pass then clears tool results only, exactly as before the setting existed.
	 */
	trimOldReasoning?: boolean
	/**
	 * Run the deterministic prune pass before the LLM summary. Default true;
	 * `false` is the user's escape hatch (setting `pruneBeforeCondense`).
	 */
	pruneBeforeCondense?: boolean
	/** Byte budget an OLD tool result may keep inline once the pruner runs. */
	pruneToolResultBudget?: number
	/**
	 * Where pruned originals are persisted. Omitted (or unavailable) disables
	 * the prune pass entirely: without a store there is nowhere for the full
	 * text to go, and a preview that cites no artifact would simply lose data.
	 */
	artifactStore?: ArtifactStore
}

export type ContextManagementResult = SummarizeResponse & {
	prevContextTokens: number
	truncationId?: string
	messagesRemoved?: number
	newContextTokensAfterTruncation?: number
	/** True when the cheap microcompaction pre-pass cleared or trimmed anything. */
	microcompacted?: boolean
	/** Number of tool results whose content was cleared by microcompaction (trimmed reasoning not counted). */
	microcompactClearedCount?: number
	/** Estimated tokens reclaimed by microcompaction, trimmed reasoning included. */
	microcompactTokensCleared?: number
	/**
	 * What microcompaction selected: the `tool_use_id`s of tool results to clear and the
	 * `reasoningTrimKey`s of reasoning blocks to shorten. Microcompaction is
	 * NON-DESTRUCTIVE: the stored content is left intact and these keys are applied as a
	 * send-time strip (see `applyMicrocompactCleared` / `applyReasoningTrims` /
	 * `buildCleanConversationHistory`). The caller stashes them as transient,
	 * recomputed-per-request state so they stay correct across mode switches.
	 */
	microcompactClearedIds?: string[]
	/** Tool results the deterministic pruner moved to `prune` artifacts. */
	prunedCount?: number
	/** Bytes the pruner removed from the conversation, net of the previews. */
	prunedBytesSaved?: number
	/**
	 * True when the prune pass alone brought the context back under the
	 * thresholds, so no LLM summary was requested this round.
	 */
	summarySkipped?: boolean
}

/**
 * Conditionally manages conversation context (condense and fallback truncation).
 *
 * @param {ContextManagementOptions} options - The options for truncation/condensation
 * @returns {Promise<ApiMessage[]>} The original, condensed, or truncated conversation messages.
 */
export async function manageContext({
	messages,
	totalTokens,
	lastMessageTokens: precomputedLastMessageTokens,
	contextWindow,
	maxTokens,
	apiHandler,
	autoCondenseContext,
	autoCondenseContextPercent,
	systemPrompt,
	taskId,
	customCondensingPrompt,
	profileThresholds,
	currentProfileId,
	metadata,
	environmentDetails,
	filesReadByRoo,
	cwd,
	rooIgnoreController,
	condenseCircuitOpen,
	previouslyClearedIds,
	trimOldReasoning,
	pruneBeforeCondense,
	pruneToolResultBudget,
	artifactStore,
}: ContextManagementOptions): Promise<ContextManagementResult> {
	let error: string | undefined
	let errorDetails: string | undefined
	let cost = 0
	if (messages.length === 0) {
		return {
			messages,
			summary: "",
			cost,
			prevContextTokens: 0,
		}
	}
	// Estimate tokens for the last message (which is always a user message),
	// unless the caller already counted them with the same handler.
	const lastMessage = messages[messages.length - 1]
	const lastMessageContent = lastMessage.content
	const lastMessageTokens =
		precomputedLastMessageTokens ??
		(Array.isArray(lastMessageContent)
			? await estimateTokenCount(lastMessageContent, apiHandler)
			: await estimateTokenCount([{ type: "text", text: lastMessageContent as string }], apiHandler))

	// Share the exact threshold/pressure decision via the pure planner.
	const plan = planContextManagementAction({
		totalTokens,
		lastMessageTokens,
		contextWindow,
		maxTokens,
		autoCondenseContext,
		autoCondenseContextPercent,
		profileThresholds,
		currentProfileId,
		condenseCircuitOpen,
		pruneBeforeCondense,
		hasArtifactStore: !!artifactStore,
		warnOnInvalidThreshold: true,
	})
	const { prevContextTokens, allowedTokens, effectiveThreshold } = plan

	// Built at most once per pass and shared by both consumers: microcompaction reads it as a
	// protection list, condense reads it as a critical-fact checklist. One linear pass over the
	// history, no model call — so it cannot fail or hallucinate on a weak local model.
	let ledgerMemo: ContextLedger | undefined
	const getLedger = (effectiveMessages?: ApiMessage[]) =>
		(ledgerMemo ??= buildContextLedger(messages, { effectiveMessages }))

	let microcompactFields: Awaited<ReturnType<typeof runMicrocompactStage>>["microcompactFields"]
	let microcompactClearedIds: string[] = []
	let microcompactTokensCleared = 0

	if (plan.shouldRunMicrocompact) {
		const mcResult = await runMicrocompactStage({
			messages,
			prevContextTokens,
			allowedTokens,
			contextWindow,
			effectiveThreshold,
			autoCondenseContext,
			apiHandler,
			taskId,
			previouslyClearedIds,
			trimOldReasoning,
			getLedger,
		})
		if (mcResult.resolvedResult) {
			return mcResult.resolvedResult
		}
		microcompactFields = mcResult.microcompactFields
		microcompactClearedIds = mcResult.microcompactClearedIds
		microcompactTokensCleared = mcResult.microcompactTokensCleared
	}

	if (plan.inPreCondensePruneBand && plan.action === "pre_condense_prune") {
		return runPreCondensePruneStage({
			messages,
			prevContextTokens,
			taskId,
			shouldRunPrune: plan.shouldRunPrune,
			pruneToolResultBudget,
			artifactStore,
			previouslyClearedIds,
		})
	}

	let historyMessages = messages
	let pruneFields: Awaited<ReturnType<typeof runPruneStage>>["pruneFields"]

	if (plan.shouldRunPrune && artifactStore) {
		const pruneResult = await runPruneStage({
			messages,
			prevContextTokens,
			allowedTokens,
			contextWindow,
			effectiveThreshold,
			autoCondenseContext,
			apiHandler,
			taskId,
			pruneToolResultBudget,
			artifactStore,
			microcompactClearedIds,
			microcompactTokensCleared,
			microcompactFields,
			previouslyClearedIds,
		})
		if (pruneResult.resolvedResult) {
			return pruneResult.resolvedResult
		}
		historyMessages = pruneResult.messages
		pruneFields = pruneResult.pruneFields
	}

	// Skip the expensive condense step when the circuit breaker is tripped: too
	// many consecutive condense attempts have failed to reduce the context, so
	// retrying the lossy summary is futile. Microcompaction (above) and truncation
	// (below) still run — they always reduce and cannot "fail" like an LLM summary.
	if (plan.shouldAttemptCondense) {
		// Condense the history as the prune pass left it (identical to the
		// pristine array when nothing was pruned). Microcompaction's clearing
		// is a send-time strip: summarizeConversation applies `clearedIds` to
		// the summary request only, so the kept raw tail and the stored
		// transcript stay pristine apart from the pruned previews, which are
		// themselves a persisted rewrite.
		const result = await summarizeConversation({
			messages: historyMessages,
			// Already holds the ids carried over from earlier requests.
			clearedIds: new Set(microcompactClearedIds),
			apiHandler,
			systemPrompt,
			taskId,
			isAutomaticTrigger: true,
			customCondensingPrompt,
			metadata,
			environmentDetails,
			filesReadByRoo,
			cwd,
			rooIgnoreController,
			// The summary is written by an LLM (often a small background model); this is the
			// checklist it is validated against, so dropped critical facts are restored
			// deterministically instead of silently lost.
			ledger: getLedger(),
			// Reported on the single condense event this call emits, with
			// `summarySkipped: false`: pruning ran but was not enough.
			pruneStats: pruneFields
				? { prunedCount: pruneFields.prunedCount, bytesSaved: pruneFields.prunedBytesSaved }
				: undefined,
		})
		if (result.error) {
			error = result.error
			errorDetails = result.errorDetails
			cost = result.cost
		} else {
			return { ...result, prevContextTokens, ...microcompactFields, ...pruneFields }
		}
	}

	// Fall back to sliding window truncation if needed
	if (plan.shouldFallbackTruncate) {
		return runTruncationStage({
			messages: historyMessages,
			prevContextTokens,
			systemPrompt,
			apiHandler,
			taskId,
			cost,
			error,
			errorDetails,
			microcompactFields,
			pruneFields,
		})
	}

	// No truncation or condensation needed. Microcompaction is carried as
	// `microcompactClearedIds` (in `microcompactFields`) and applied at
	// send time, never persisted here. A prune, if one ran, IS persisted, so
	// return the history as the pruner left it.
	return {
		messages: historyMessages,
		summary: "",
		cost,
		prevContextTokens,
		error,
		errorDetails,
		...microcompactFields,
		...pruneFields,
	}
}
