import type { Anthropic } from "@anthropic-ai/sdk"

import { TelemetryService } from "@tumble-code/telemetry"
import { PRUNE_CONDENSE_DEFAULTS, TelemetryEventName } from "@tumble-code/types"

import type { ApiHandler } from "../../api"
import type { ArtifactStore } from "../artifacts/ArtifactStore"
import { computeCondenseKeepBoundary, getEffectiveApiHistory } from "../condense"
import { pruneToolResults } from "../condense/toolResultPruner"
import type { ApiMessage } from "../task-persistence/apiMessages"
import { estimateTokenCount, truncateConversation, type ContextManagementResult } from "./index"
import type { ContextLedger } from "./ledger"
import {
	microcompactToolResults,
	microcompactTarget,
	MICROCOMPACT_CHARS_PER_TOKEN,
	MICROCOMPACT_PLACEHOLDER_TOKENS,
} from "./microcompact"
import { selectReasoningTrims } from "./reasoningTrim"

type MicrocompactFields = {
	microcompacted: true
	microcompactClearedCount: number
	microcompactTokensCleared: number
	microcompactClearedIds: string[]
}

type PruneFields = {
	prunedCount: number
	prunedBytesSaved: number
	summarySkipped: false
}

export interface MicrocompactStageParams {
	messages: ApiMessage[]
	prevContextTokens: number
	allowedTokens: number
	contextWindow: number
	effectiveThreshold: number
	autoCondenseContext: boolean
	apiHandler: ApiHandler
	taskId: string
	previouslyClearedIds?: ReadonlySet<string>
	trimOldReasoning?: boolean
	getLedger: (effectiveMessages?: ApiMessage[]) => ContextLedger
}

export interface MicrocompactStageResult {
	microcompactClearedIds: string[]
	microcompactTokensCleared: number
	microcompactFields?: MicrocompactFields
	resolvedResult?: ContextManagementResult
}

/**
 * Runs the non-destructive microcompaction pre-pass (optional old-reasoning trim
 * followed by tool-result clearing).
 *
 * Returns `resolvedResult` when send-time stripping alone brings the context
 * back under both thresholds, allowing `manageContext` to skip pruning,
 * summarization, and truncation.
 */
export async function runMicrocompactStage({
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
}: MicrocompactStageParams): Promise<MicrocompactStageResult> {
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
	const effectiveMessages = getEffectiveApiHistory(messages)
	const select = (targetChars: number, needChars: number) => {
		const reasoning = trimOldReasoning
			? selectReasoningTrims(messages, {
					targetChars,
					alreadyTrimmed: previouslyClearedIds,
					effectiveMessages,
				})
			: { keys: [], reclaimedChars: 0 }
		const mc = microcompactToolResults(messages, {
			// Zero when reasoning alone met the target: the tool results a previous request
			// cleared are still carried over, nothing new is cleared.
			targetChars: Math.max(0, targetChars - reasoning.reclaimedChars),
			needChars: Math.max(0, needChars - reasoning.reclaimedChars),
			// Marks which results carry facts the model cannot cheaply re-derive.
			criticalToolUseIds: getLedger(effectiveMessages).criticalToolUseIds,
			alreadyClearedToolUseIds: previouslyClearedIds,
			effectiveMessages,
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

	if (mc.clearedCount === 0 && reasoning.keys.length === 0) {
		return {
			microcompactClearedIds: [],
			microcompactTokensCleared: 0,
		}
	}

	const microcompactClearedCount = mc.clearedCount
	const microcompactClearedIds = [...reasoning.keys, ...mc.clearedToolUseIds]
	const grossTokensCleared = mc.clearedText
		? await estimateTokenCount([{ type: "text", text: mc.clearedText }], apiHandler)
		: 0
	// Net of the placeholder written back into each cleared result: that is what the
	// strip actually removes from the payload, and therefore what the next request has
	// to add back to recover the pristine size (see nextMicrocompactStrippedTokens).
	const toolTokensCleared = Math.max(0, grossTokensCleared - MICROCOMPACT_PLACEHOLDER_TOKENS * mc.clearedCount)
	// Selection measures the reasoning reclaim in chars, already net of the markers.
	// MICROCOMPACT_CHARS_PER_TOKEN converts it to the `estimateTokenCount` scale (tiktoken
	// times TOKEN_FUDGE_FACTOR) the tool-result tokens above are on, so the two add up
	// without counting the removed text a second time.
	const reasoningTokensCleared = Math.round(reasoning.reclaimedChars / MICROCOMPACT_CHARS_PER_TOKEN)
	const microcompactTokensCleared = toolTokensCleared + reasoningTokensCleared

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
			microcompactClearedIds,
			microcompactTokensCleared,
			resolvedResult: {
				messages, // pristine — clearing is applied at send time, not persisted
				summary: "",
				cost: 0,
				prevContextTokens,
				newContextTokens,
				microcompacted: true,
				microcompactClearedCount,
				microcompactTokensCleared,
				microcompactClearedIds,
			},
		}
	}

	// Only surface microcompaction fields when the pre-pass actually ran, so the
	// no-op result shape stays backward-compatible with existing callers/tests.
	return {
		microcompactClearedIds,
		microcompactTokensCleared,
		microcompactFields: {
			microcompacted: true,
			microcompactClearedCount,
			microcompactTokensCleared,
			microcompactClearedIds,
		},
	}
}

export interface PreCondensePruneStageParams {
	messages: ApiMessage[]
	prevContextTokens: number
	taskId: string
	shouldRunPrune: boolean
	pruneToolResultBudget?: number
	artifactStore?: ArtifactStore
	previouslyClearedIds?: ReadonlySet<string>
}

/**
 * Silent automatic pre-condense pruning: once usage enters the soft band
 * (>= PRE_CONDENSE_PRUNE_RATIO of the effective threshold) before full
 * condense triggers, move old bulky tool outputs to `read_artifact` at $0
 * cost without ever showing a condense spinner or announcing a prune row.
 */
export async function runPreCondensePruneStage({
	messages,
	prevContextTokens,
	taskId,
	shouldRunPrune,
	pruneToolResultBudget,
	artifactStore,
	previouslyClearedIds,
}: PreCondensePruneStageParams): Promise<ContextManagementResult> {
	if (shouldRunPrune && artifactStore) {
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

export interface PruneStageParams {
	messages: ApiMessage[]
	prevContextTokens: number
	allowedTokens: number
	contextWindow: number
	effectiveThreshold: number
	autoCondenseContext: boolean
	apiHandler: ApiHandler
	taskId: string
	pruneToolResultBudget?: number
	artifactStore: ArtifactStore
	microcompactClearedIds: string[]
	microcompactTokensCleared: number
	microcompactFields?: MicrocompactFields
	previouslyClearedIds?: ReadonlySet<string>
}

export interface PruneStageResult {
	messages: ApiMessage[]
	pruneFields?: PruneFields
	resolvedResult?: ContextManagementResult
}

/**
 * Deterministic pressure-time prune pass.
 *
 * Runs AFTER microcompaction and BEFORE the summary, and the order is the
 * whole design (mirrors dsh's compaction-basic, where the tool-result pruner
 * precedes any model call):
 *
 * 1. Microcompaction is FREE and REVERSIBLE. It only strips the outgoing copy
 *    of the request, so a mid-task switch to a wider-context model silently
 *    gets the full text back. If it alone relieves the pressure we already
 *    returned above and never get here.
 * 2. Pruning is nearly free but DESTRUCTIVE to the stored history: the
 *    original moves to a `prune` artifact and the block keeps a head/tail
 *    preview that cites the artifact id. Nothing is lost to the task (one
 *    `read_artifact` call brings it back), but the change must be persisted,
 *    which is why it only runs once microcompaction has been exhausted.
 * 3. The LLM summary is expensive, slow, and genuinely lossy (a paraphrase
 *    written by a model that can be wrong), so it stays the last resort.
 *
 * Results microcompaction already selected are skipped: their text is absent
 * from this request's payload anyway, so pruning them would spend a disk
 * write for zero reclaim this round. The skip set also receives the
 * `reasoning:<ts>` keys of trimmed reasoning; they never equal a tool_use_id,
 * so they skip nothing.
 */
export async function runPruneStage({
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
}: PruneStageParams): Promise<PruneStageResult> {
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

	if (pruned.prunedCount === 0) {
		return { messages }
	}

	const historyMessages = pruned.messages
	const prunedCount = pruned.prunedCount
	const prunedBytesSaved = pruned.bytesSaved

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
	const [removedTokens, replacementTokens] = await Promise.all([
		estimateTokenCount([{ type: "text", text: pruned.prunedText }], apiHandler),
		estimateTokenCount([{ type: "text", text: pruned.replacementText }], apiHandler),
	])
	const pruneTokensSaved = Math.max(0, removedTokens - replacementTokens)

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
			messages: historyMessages,
			resolvedResult: {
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
			},
		}
	}

	// Surfaced on every later return so the caller can report the pass even when
	// it was not enough on its own.
	return {
		messages: historyMessages,
		pruneFields: { prunedCount, prunedBytesSaved, summarySkipped: false },
	}
}

export interface TruncationStageParams {
	messages: ApiMessage[]
	prevContextTokens: number
	systemPrompt: string
	apiHandler: ApiHandler
	taskId: string
	cost: number
	error?: string
	errorDetails?: string
	microcompactFields?: MicrocompactFields
	pruneFields?: PruneFields
}

/**
 * Fallback sliding-window truncation plus token recount for the remaining
 * visible conversation messages and system prompt.
 */
export async function runTruncationStage({
	messages,
	prevContextTokens,
	systemPrompt,
	apiHandler,
	taskId,
	cost,
	error,
	errorDetails,
	microcompactFields,
	pruneFields,
}: TruncationStageParams): Promise<ContextManagementResult> {
	const truncationResult = truncateConversation(messages, 0.5, taskId)

	// Calculate new context tokens after truncation by counting non-truncated messages
	// Messages with truncationParent are hidden, so we count only those without it
	const effectiveMessages = truncationResult.messages.filter(
		(msg) => !msg.truncationParent && !msg.isTruncationMarker,
	)

	// Include system prompt tokens so this value matches what we send to the API.
	// Note: `prevContextTokens` is computed locally here (totalTokens + lastMessageTokens).
	const blocksToCount: Anthropic.Messages.ContentBlockParam[] = [{ type: "text", text: systemPrompt }]
	for (const msg of effectiveMessages) {
		const content = msg.content
		if (Array.isArray(content)) {
			blocksToCount.push(...content)
		} else if (typeof content === "string") {
			blocksToCount.push({ type: "text", text: content })
		}
	}
	const newContextTokensAfterTruncation = await estimateTokenCount(blocksToCount, apiHandler)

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
