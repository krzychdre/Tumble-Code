import { resolveExecutionPolicy } from "@tumble-code/types"

import { allowedContextTokens } from "./contextAllowance"
import { isInPreCondensePruneBand, resolveCondenseThreshold } from "./preCondensePrune"

export interface ContextPlanInput {
	totalTokens: number
	lastMessageTokens: number
	contextWindow: number
	maxTokens?: number | null
	autoCondenseContext: boolean
	autoCondenseContextPercent: number
	profileThresholds: Record<string, number>
	currentProfileId: string
	/** Optional provider settings so callers can let ExecutionPolicy cap thresholds and disable pruning. */
	apiConfiguration?: { compactProfile?: boolean } | null
	condenseCircuitOpen?: boolean
	pruneBeforeCondense?: boolean
	hasArtifactStore?: boolean
	warnOnInvalidThreshold?: boolean
}

export type ContextPlanAction = "none" | "pre_condense_prune" | "manage"

export interface ContextManagementPlan {
	readonly action: ContextPlanAction
	readonly prevContextTokens: number
	readonly contextPercent: number
	readonly allowedTokens: number
	readonly effectiveThreshold: number
	readonly overCondenseThreshold: boolean
	readonly overAllowedTokens: boolean
	readonly inPreCondensePruneBand: boolean
	readonly shouldRunMicrocompact: boolean
	readonly shouldRunPrune: boolean
	readonly shouldAttemptCondense: boolean
	readonly shouldFallbackTruncate: boolean
}

/**
 * Pure, side-effect-free planner for context management.
 *
 * Shared by `TaskContextManager` (UI/prep check) and `manageContext` (runtime execution) so
 * thresholds and stage ordering (`microcompact -> preCondensePrune -> condense -> truncate`)
 * stay in one place and cannot drift.
 */
export function planContextManagementAction(input: ContextPlanInput): ContextManagementPlan {
	const policy = resolveExecutionPolicy(input.apiConfiguration)
	const globalPercent =
		policy.condenseThresholdCeiling !== undefined
			? Math.min(input.autoCondenseContextPercent, policy.condenseThresholdCeiling)
			: input.autoCondenseContextPercent

	const prevContextTokens = input.totalTokens + input.lastMessageTokens
	const allowedTokens = allowedContextTokens(input.contextWindow, input.maxTokens)
	const effectiveThreshold = resolveCondenseThreshold(
		input.profileThresholds,
		input.currentProfileId,
		globalPercent,
		input.warnOnInvalidThreshold ?? false,
	)
	const contextPercent = input.contextWindow > 0 ? (100 * prevContextTokens) / input.contextWindow : 0
	const overCondenseThreshold = input.autoCondenseContext && contextPercent >= effectiveThreshold
	const overAllowedTokens = prevContextTokens > allowedTokens
	const pressure = overCondenseThreshold || overAllowedTokens

	const inPreCondensePruneBand = isInPreCondensePruneBand({
		totalTokens: input.totalTokens,
		contextWindow: input.contextWindow,
		maxTokens: input.maxTokens,
		autoCondenseContext: input.autoCondenseContext,
		autoCondenseContextPercent: globalPercent,
		profileThresholds: input.profileThresholds,
		currentProfileId: input.currentProfileId,
		lastMessageTokens: input.lastMessageTokens,
	})

	const pruneAllowed =
		policy.allowPruneBeforeCondense && input.pruneBeforeCondense !== false && (input.hasArtifactStore ?? true)

	const action: ContextPlanAction = pressure ? "manage" : inPreCondensePruneBand ? "pre_condense_prune" : "none"

	return {
		action,
		prevContextTokens,
		contextPercent,
		allowedTokens,
		effectiveThreshold,
		overCondenseThreshold,
		overAllowedTokens,
		inPreCondensePruneBand,
		shouldRunMicrocompact: pressure,
		shouldRunPrune: pruneAllowed && (pressure || inPreCondensePruneBand),
		shouldAttemptCondense: pressure && input.autoCondenseContext && !input.condenseCircuitOpen,
		shouldFallbackTruncate: overAllowedTokens,
	}
}
