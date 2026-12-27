import { isCompactProfile } from "./provider-settings.js"

/**
 * Default condense threshold ceiling (percent of the context window) under the compact profile.
 *
 * Worked for a 40,960-token window with the 4,096-token compact output reservation: the hard limit
 * (`allowedTokens`, 90% minus the reservation) sits at 32,768 tokens (80%). Starting condense at
 * 70% leaves ~8k tokens of headroom for the turn that crossed the threshold and estimator drift,
 * while avoiding frequent condenses on small local GPUs.
 */
export const COMPACT_CONDENSE_THRESHOLD_PERCENT = 70

/**
 * Declarative execution policy resolved from a task's provider settings.
 *
 * Centralizes what "compact mode" (small local models) changes across providers, prompts, context
 * management, checkpoints, and tool-result handling so humans can read every behavioral difference
 * in one place instead of hunting for `isCompactProfile(...)` across the codebase.
 */
export interface ExecutionPolicy {
	readonly isCompact: boolean
	readonly promptVariant: "standard" | "compact"
	readonly parallelToolCalls: boolean
	readonly toolResultMode: "spill-to-artifact" | "inline-cap"
	readonly allowPruneBeforeCondense: boolean
	readonly condenseThresholdCeiling: number | undefined
	readonly enforceOutputTokenCap: boolean
	readonly checkpointNewTask: boolean
}

const STANDARD_EXECUTION_POLICY: ExecutionPolicy = Object.freeze({
	isCompact: false,
	promptVariant: "standard",
	parallelToolCalls: true,
	toolResultMode: "spill-to-artifact",
	allowPruneBeforeCondense: true,
	condenseThresholdCeiling: undefined,
	enforceOutputTokenCap: false,
	checkpointNewTask: true,
})

const COMPACT_EXECUTION_POLICY: ExecutionPolicy = Object.freeze({
	isCompact: true,
	promptVariant: "compact",
	parallelToolCalls: false,
	toolResultMode: "inline-cap",
	allowPruneBeforeCondense: false,
	condenseThresholdCeiling: COMPACT_CONDENSE_THRESHOLD_PERCENT,
	enforceOutputTokenCap: true,
	checkpointNewTask: false,
})

/**
 * Resolves the execution policy for a provider profile.
 *
 * Returns one of two frozen policy objects (no allocation on hot paths).
 */
export function resolveExecutionPolicy(settings?: { compactProfile?: boolean } | null): ExecutionPolicy {
	return isCompactProfile(settings) ? COMPACT_EXECUTION_POLICY : STANDARD_EXECUTION_POLICY
}
