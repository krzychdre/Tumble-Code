import { Anthropic } from "@anthropic-ai/sdk"
import crypto from "crypto"

import { TelemetryService } from "@tumble-code/telemetry"

import { ApiHandler, ApiHandlerCreateMessageMetadata } from "../../api"
import {
	computeCondenseKeepBoundary,
	summarizeConversation,
	SummarizeResponse,
} from "../condense"
import { pruneToolResults } from "../condense/toolResultPruner"
import type { ArtifactStore } from "../artifacts/ArtifactStore"
import { ApiMessage } from "../task-persistence/apiMessages"
import { PRUNE_CONDENSE_DEFAULTS, TelemetryEventName } from "@tumble-code/types"
import { RooIgnoreController } from "../ignore/RooIgnoreController"
import {
	microcompactToolResults,
	microcompactTarget,
	MICROCOMPACT_CHARS_PER_TOKEN,
	MICROCOMPACT_PLACEHOLDER_TOKENS,
} from "./microcompact"
import { selectReasoningTrims } from "./reasoningTrim"
import { allowedContextTokens, TOKEN_BUFFER_PERCENTAGE } from "./contextAllowance"
import {
	isInPreCondensePruneBand,
	PRE_CONDENSE_PRUNE_RATIO,
	resolveCondenseThreshold,
} from "./preCondensePrune"
import { buildContextLedger, type ContextLedger } from "./ledger"

export { isInPreCondensePruneBand, PRE_CONDENSE_PRUNE_RATIO, resolveCondenseThreshold }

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
	const messagesToRemove = rawMessagesToRemove - (rawMessagesToRemove % 2)

	if (messagesToRemove <= 0) {
		// Nothing to truncate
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

	// Find the actual boundary - the index right after the last truncated message
	const lastTruncatedVisibleIndex = visibleIndices[messagesToRemove] // Last visible message being truncated
	// If all visible messages except the first are truncated, insert marker at the end
	const firstKeptVisibleIndex = visibleIndices[messagesToRemove + 1] ?? taggedMessages.length

	// Insert truncation marker at the actual boundary (between last truncated and first kept)
	const firstKeptTs = messages[firstKeptVisibleIndex]?.ts ?? Date.now()
	const truncationMarker: ApiMessage = {
		role: "user",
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
 * Options for checking if context management will likely run.
 * A subset of ContextManagementOptions with only the fields needed for threshold calculation.
 */
export type WillManageContextOptions = {
	totalTokens: number
	contextWindow: number
	maxTokens?: number | null
	autoCondenseContext: boolean
	autoCondenseContextPercent: number
	profileThresholds: Record<string, number>
	currentProfileId: string
	lastMessageTokens: number
}

/**
 * Checks whether context management (condensation or truncation) will likely run based on current token usage.
 *
 * This is useful for showing UI indicators before `manageContext` is actually called,
 * sharing the threshold resolution with it (resolveCondenseThreshold).
 *
 * @param {WillManageContextOptions} options - The options for threshold calculation
 * @returns {boolean} True if context management will likely run, false otherwise
 */
export function willManageContext({
	totalTokens,
	contextWindow,
	maxTokens,
	autoCondenseContext,
	autoCondenseContextPercent,
	profileThresholds,
	currentProfileId,
	lastMessageTokens,
}: WillManageContextOptions): boolean {
	if (!autoCondenseContext) {
		// When auto-condense is disabled, only truncation can occur
		return totalTokens + lastMessageTokens > allowedContextTokens(contextWindow, maxTokens)
	}

	const prevContextTokens = totalTokens + lastMessageTokens
	const allowedTokens = allowedContextTokens(contextWindow, maxTokens)

	const effectiveThreshold = resolveCondenseThreshold(profileThresholds, currentProfileId, autoCondenseContextPercent)

	const contextPercent = (100 * prevContextTokens) / contextWindow
	return contextPercent >= effectiveThreshold || prevContextTokens > allowedTokens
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
	// Estimate tokens for the last message (which is always a user message),
	// unless the caller already counted them with the same handler.
	const lastMessage = messages[messages.length - 1]
	const lastMessageContent = lastMessage.content
	const lastMessageTokens =
		precomputedLastMessageTokens ??
		(Array.isArray(lastMessageContent)
			? await estimateTokenCount(lastMessageContent, apiHandler)
			: await estimateTokenCount([{ type: "text", text: lastMessageContent as string }], apiHandler))

	// Calculate total effective tokens (totalTokens never includes the last message)
	const prevContextTokens = totalTokens + lastMessageTokens

	// Calculate available tokens for conversation history
	// Truncate if we're within TOKEN_BUFFER_PERCENTAGE of the context window
	const allowedTokens = allowedContextTokens(contextWindow, maxTokens)

	const effectiveThreshold = resolveCondenseThreshold(
		profileThresholds,
		currentProfileId,
		autoCondenseContextPercent,
		true,
	)

	const contextPercent = (100 * prevContextTokens) / contextWindow
	const overCondenseThreshold = autoCondenseContext && contextPercent >= effectiveThreshold
	const overAllowedTokens = prevContextTokens > allowedTokens

	// --- Microcompaction pre-pass (cheap, no-LLM, lossless to the dialogue) ---
	// Before resorting to the expensive, lossy full summarization, identify OLD
	// tool results to clear. Old tool output is the dominant, lowest-signal token
	// sink in a coding session, and clearing it often frees enough to avoid
	// summarizing entirely. This mirrors Claude Code's `microcompact → autocompact`
	// ordering: the expensive summary is the last resort, not the first response to
	// any overflow.
	//
	// Selection is need-adaptive with hysteresis. While the decisions carried over from
	// earlier requests still cover the overflow over the binding ceiling, nothing new is
	// selected and the sent prefix stays byte-identical. Once growth has used that up, a
	// pass clears the oldest results down to a low-water mark `MICROCOMPACT_HEADROOM_FRACTION`
	// of the window below the ceiling, sparing the ones the context ledger marks critical
	// (unresolved errors, validation outcomes, file writes), so the following turns run on
	// the carried-over selection again.
	//
	// NON-DESTRUCTIVE: we only SELECT the ids here (for the freed-token estimate and
	// for the send-time strip). The stored `tool_result` content is left pristine;
	// the actual clearing is applied to the outgoing request copy by
	// `buildCleanConversationHistory`. The caller stashes the returned ids as
	// transient, recomputed-per-request state so a wider-context mode (after a mode
	// switch) simply clears nothing. condense/truncate below run on pristine
	// `messages`, so branch 2's kept raw tail stays pristine too.
	//
	// With `trimOldReasoning` the same pass first shortens long reasoning blocks of
	// old assistant turns (reasoningTrim.ts), through the same id set and the same
	// send-time strip.
	let microcompacted = false
	let microcompactClearedCount = 0
	let microcompactTokensCleared = 0
	let microcompactClearedIds: string[] = []

	// Built at most once per pass and shared by both consumers: microcompaction reads it as a
	// protection list, condense reads it as a critical-fact checklist. One linear pass over the
	// history, no model call — so it cannot fail or hallucinate on a weak local model.
	let ledgerMemo: ContextLedger | undefined
	const getLedger = () => (ledgerMemo ??= buildContextLedger(messages))

	if (overCondenseThreshold || overAllowedTokens) {
		// The binding ceiling is whichever limit we are actually being pushed against.
		// When auto-condense is off, only the hard allowance applies.
		const condenseCeilingTokens = autoCondenseContext
			? (contextWindow * effectiveThreshold) / 100
			: Number.POSITIVE_INFINITY
		const ceilingTokens = Math.min(condenseCeilingTokens, allowedTokens)
		const target = microcompactTarget(prevContextTokens - ceilingTokens, contextWindow)

		// Old reasoning goes FIRST, tool results only cover what it leaves (opt-in, see
		// `trimOldReasoning`). A trimmed reasoning block keeps its head, its findings and its
		// last paragraph, so the model needs no recovery action; a cleared tool result can
		// cost a re-read or a re-run, which is one more request. Previously trimmed blocks
		// are carried over like previously cleared results (both live in the same id set).
		const select = (targetChars: number, needChars: number) => {
			const reasoning = trimOldReasoning
				? selectReasoningTrims(messages, { targetChars, alreadyTrimmed: previouslyClearedIds })
				: { keys: [], reclaimedChars: 0 }
			const mc = microcompactToolResults(messages, {
				// Zero when reasoning alone met the target: the tool results a previous request
				// cleared are still carried over, nothing new is cleared.
				targetChars: Math.max(0, targetChars - reasoning.reclaimedChars),
				needChars: Math.max(0, needChars - reasoning.reclaimedChars),
				// Marks which results carry facts the model cannot cheaply re-derive.
				criticalToolUseIds: getLedger().criticalToolUseIds,
				alreadyClearedToolUseIds: previouslyClearedIds,
			})
			return { reasoning, mc }
		}

		// Both carry-overs together decide: checking reasoning alone would trim new blocks
		// while the carried tool results already cover the overflow.
		const carried = select(0, 0)
		const { reasoning, mc } =
			carried.reasoning.reclaimedChars + carried.mc.reclaimedChars >= target.needChars
				? carried
				: select(target.targetChars, target.needChars)
		if (mc.clearedCount > 0 || reasoning.keys.length > 0) {
			microcompacted = true
			microcompactClearedCount = mc.clearedCount
			microcompactClearedIds = [...reasoning.keys, ...mc.clearedToolUseIds]
			const grossTokensCleared = mc.clearedText
				? await estimateTokenCount([{ type: "text", text: mc.clearedText }], apiHandler)
				: 0
			// Net of the placeholder written back into each cleared result: that is what the
			// strip actually removes from the payload, and therefore what the next request has
			// to add back to recover the pristine size (see nextMicrocompactStrippedTokens).
			const toolTokensCleared = Math.max(
				0,
				grossTokensCleared - MICROCOMPACT_PLACEHOLDER_TOKENS * mc.clearedCount,
			)
			// Selection measures the reasoning reclaim in chars, already net of the markers.
			// MICROCOMPACT_CHARS_PER_TOKEN converts it to the `estimateTokenCount` scale (tiktoken
			// times TOKEN_FUDGE_FACTOR) the tool-result tokens above are on, so the two add up
			// without counting the removed text a second time.
			const reasoningTokensCleared = Math.round(reasoning.reclaimedChars / MICROCOMPACT_CHARS_PER_TOKEN)
			microcompactTokensCleared = toolTokensCleared + reasoningTokensCleared

			// No reasoning-specific fields: `cleared` and `candidates` stay tool-result counts,
			// and `tokensCleared` simply includes the trimmed reasoning.
			TelemetryService.instance.capture(TelemetryEventName.CONTEXT_MICROCOMPACTED, {
				taskId,
				candidates: mc.candidateCount,
				cleared: mc.clearedCount,
				protectedResults: mc.protectedCount,
				releasedProtected: mc.releasedProtectedCount,
				tokensCleared: microcompactTokensCleared,
				prevContextTokens,
				// The review's `reclaim ratio`: share of the pre-pass context this cost-free
				// pass gave back.
				reclaimRatio: prevContextTokens > 0 ? microcompactTokensCleared / prevContextTokens : 0,
			})

			// Estimate the post-strip context size. If clearing old tool output (and
			// trimming old reasoning) at send time will bring us back under both
			// thresholds, we are done: skip the expensive summarization (and
			// truncation) entirely. This is the "quiet" path that keeps the
			// conversation fully intact.
			const newContextTokens = Math.max(0, prevContextTokens - microcompactTokensCleared)
			const newContextPercent = (100 * newContextTokens) / contextWindow
			const stillOverCondense = autoCondenseContext && newContextPercent >= effectiveThreshold
			const stillOverAllowed = newContextTokens > allowedTokens
			if (!stillOverCondense && !stillOverAllowed) {
				return {
					messages, // pristine — clearing is applied at send time, not persisted
					summary: "",
					cost: 0,
					prevContextTokens,
					newContextTokens,
					microcompacted: true,
					microcompactClearedCount,
					microcompactTokensCleared,
					microcompactClearedIds,
				}
			}
		}
	}

	// Only surface microcompaction fields when the pre-pass actually ran, so the
	// no-op result shape stays backward-compatible with existing callers/tests.
	const microcompactFields = microcompacted
		? { microcompacted, microcompactClearedCount, microcompactTokensCleared, microcompactClearedIds }
		: undefined

	// --- Deterministic prune pass (cheap, no-LLM, destructive but recoverable) ---
	//
	// Runs AFTER microcompaction and BEFORE the summary, and the order is the
	// whole design (mirrors dsh's compaction-basic, where the tool-result pruner
	// precedes any model call):
	//
	// 1. Microcompaction is FREE and REVERSIBLE. It only strips the outgoing copy
	//    of the request, so a mid-task switch to a wider-context model silently
	//    gets the full text back. If it alone relieves the pressure we already
	//    returned above and never get here.
	// 2. Pruning is nearly free but DESTRUCTIVE to the stored history: the
	//    original moves to a `prune` artifact and the block keeps a head/tail
	//    preview that cites the artifact id. Nothing is lost to the task (one
	//    `read_artifact` call brings it back), but the change must be persisted,
	//    which is why it only runs once microcompaction has been exhausted.
	// 3. The LLM summary is expensive, slow, and genuinely lossy (a paraphrase
	//    written by a model that can be wrong), so it stays the last resort.
	//
	// Results microcompaction already selected are skipped: their text is absent
	// from this request's payload anyway, so pruning them would spend a disk
	// write for zero reclaim this round. The skip set also receives the
	// `reasoning:<ts>` keys of trimmed reasoning; they never equal a tool_use_id,
	// so they skip nothing.
	let historyMessages = messages
	let prunedCount = 0
	let prunedBytesSaved = 0
	let pruneTokensSaved = 0

	const inPreCondensePruneBand = isInPreCondensePruneBand({
		totalTokens,
		contextWindow,
		maxTokens,
		autoCondenseContext,
		autoCondenseContextPercent,
		profileThresholds,
		currentProfileId,
		lastMessageTokens,
	})

	// Silent automatic pre-condense pruning: once usage enters the soft band
	// (>= PRE_CONDENSE_PRUNE_RATIO of the effective threshold) before full
	// condense triggers, move old bulky tool outputs to `read_artifact` at $0
	// cost without ever showing a condense spinner or announcing a prune row.
	if (!overCondenseThreshold && !overAllowedTokens && inPreCondensePruneBand) {
		if (pruneBeforeCondense !== false && artifactStore) {
			const pruned = await pruneToolResults(messages, {
				keepBoundary: computeCondenseKeepBoundary(messages),
				budgetBytes: pruneToolResultBudget ?? PRUNE_CONDENSE_DEFAULTS.DEFAULT_TOOL_RESULT_BUDGET,
				store: artifactStore,
				skipToolUseIds: previouslyClearedIds,
			})
			if (pruned.prunedCount > 0) {
				TelemetryService.instance.capture(TelemetryEventName.CONTEXT_PRUNED, {
					taskId,
					prunedCount: pruned.prunedCount,
					bytesSaved: pruned.bytesSaved,
				})
				return {
					messages: pruned.messages,
					summary: "",
					cost: 0,
					prevContextTokens,
					prunedCount: pruned.prunedCount,
					prunedBytesSaved: pruned.bytesSaved,
				}
			}
		}
		return {
			messages,
			summary: "",
			cost: 0,
			prevContextTokens,
		}
	}

	const pruneEnabled =
		pruneBeforeCondense !== false && !!artifactStore && (overCondenseThreshold || overAllowedTokens)

	if (pruneEnabled && artifactStore) {
		const skipToolUseIds = new Set<string>(microcompactClearedIds)
		for (const id of previouslyClearedIds ?? []) {
			skipToolUseIds.add(id)
		}

		// The same boundary a condense would keep verbatim, so the pruner and the
		// summarizer agree on exactly which tail is the model's working set.
		const pruned = await pruneToolResults(messages, {
			keepBoundary: computeCondenseKeepBoundary(messages),
			budgetBytes: pruneToolResultBudget ?? PRUNE_CONDENSE_DEFAULTS.DEFAULT_TOOL_RESULT_BUDGET,
			store: artifactStore,
			skipToolUseIds,
		})

		if (pruned.prunedCount > 0) {
			historyMessages = pruned.messages
			prunedCount = pruned.prunedCount
			prunedBytesSaved = pruned.bytesSaved

			// Remeasure with the estimator the pressure decision itself uses, and
			// price only what changed: the removed originals minus the previews
			// written back in their place. Two counts on the touched text beat one
			// count of the whole (large) history.
			//
			// The two numbers are NOT on the same scale, and that is a known,
			// deliberate approximation carried over from the microcompaction
			// pre-pass above: `prevContextTokens` comes from what the provider
			// actually billed, while `estimateTokenCount` multiplies tiktoken by
			// TOKEN_FUDGE_FACTOR (1.5). So the reclaim is systematically
			// OVER-estimated, and the pass can decide it cleared enough when it
			// did not. The cost of being wrong is bounded and self-correcting:
			// the next turn measures the real size, finds itself over the
			// threshold again, and runs another round (which by then has less
			// left to prune, since the pass is idempotent). Under-estimating
			// would be the worse failure, because it would summarize when a free
			// pass would have done.
			const removedTokens = await estimateTokenCount([{ type: "text", text: pruned.prunedText }], apiHandler)
			const replacementTokens = await estimateTokenCount(
				[{ type: "text", text: pruned.replacementText }],
				apiHandler,
			)
			pruneTokensSaved = Math.max(0, removedTokens - replacementTokens)

			const newContextTokens = Math.max(0, prevContextTokens - microcompactTokensCleared - pruneTokensSaved)
			const newContextPercent = (100 * newContextTokens) / contextWindow
			const stillOverCondense = autoCondenseContext && newContextPercent >= effectiveThreshold
			const stillOverAllowed = newContextTokens > allowedTokens

			if (!stillOverCondense && !stillOverAllowed) {
				// The cheap pass was enough: advance the surface without a summary.
				// Its OWN event, not the condense one: no summary was written this
				// round, and firing "Context Condensed" here would inflate every
				// existing condense count and cost chart. How often the summary was
				// avoided is this event's count against the condense events that
				// carry `summarySkipped: false`.
				TelemetryService.instance.capture(TelemetryEventName.CONTEXT_PRUNED, {
					taskId,
					prunedCount,
					bytesSaved: prunedBytesSaved,
				})

				return {
					// PRUNED, not pristine: the originals now live on disk, so this
					// rewrite has to be persisted or the artifact ids in the
					// previews would point at text the history still holds inline.
					messages: historyMessages,
					summary: "",
					cost: 0,
					prevContextTokens,
					newContextTokens,
					prunedCount,
					prunedBytesSaved,
					summarySkipped: true,
					...microcompactFields,
				}
			}
		}
	}

	// Surfaced on every later return so the caller can report the pass even when
	// it was not enough on its own.
	const pruneFields = prunedCount > 0 ? { prunedCount, prunedBytesSaved, summarySkipped: false } : undefined

	// Skip the expensive condense step when the circuit breaker is tripped: too
	// many consecutive condense attempts have failed to reduce the context, so
	// retrying the lossy summary is futile. Microcompaction (above) and truncation
	// (below) still run — they always reduce and cannot "fail" like an LLM summary.
	if (autoCondenseContext && !condenseCircuitOpen) {
		if (contextPercent >= effectiveThreshold || prevContextTokens > allowedTokens) {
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
				pruneStats: pruneFields ? { prunedCount, bytesSaved: prunedBytesSaved } : undefined,
			})
			if (result.error) {
				error = result.error
				errorDetails = result.errorDetails
				cost = result.cost
			} else {
				return { ...result, prevContextTokens, ...microcompactFields, ...pruneFields }
			}
		}
	}

	// Fall back to sliding window truncation if needed
	if (prevContextTokens > allowedTokens) {
		const truncationResult = truncateConversation(historyMessages, 0.5, taskId)

		// Calculate new context tokens after truncation by counting non-truncated messages
		// Messages with truncationParent are hidden, so we count only those without it
		const effectiveMessages = truncationResult.messages.filter(
			(msg) => !msg.truncationParent && !msg.isTruncationMarker,
		)

		// Include system prompt tokens so this value matches what we send to the API.
		// Note: `prevContextTokens` is computed locally here (totalTokens + lastMessageTokens).
		let newContextTokensAfterTruncation = await estimateTokenCount(
			[{ type: "text", text: systemPrompt }],
			apiHandler,
		)

		for (const msg of effectiveMessages) {
			const content = msg.content
			if (Array.isArray(content)) {
				newContextTokensAfterTruncation += await estimateTokenCount(content, apiHandler)
			} else if (typeof content === "string") {
				newContextTokensAfterTruncation += await estimateTokenCount(
					[{ type: "text", text: content }],
					apiHandler,
				)
			}
		}

		return {
			messages: truncationResult.messages,
			prevContextTokens,
			summary: "",
			cost,
			error,
			errorDetails,
			truncationId: truncationResult.truncationId,
			messagesRemoved: truncationResult.messagesRemoved,
			newContextTokensAfterTruncation,
			...microcompactFields,
			...pruneFields,
		}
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
