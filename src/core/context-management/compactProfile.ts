// Context-management rules of the compact profile (small local models, see
// ai_plans/archive/2026-10/2026-10-10_19-36_compact-small-model-profile.md). Kept out of index.ts so the
// specs that stub the whole context-management module do not have to stub these too.
import { COMPACT_CONDENSE_THRESHOLD_PERCENT, resolveExecutionPolicy } from "@tumble-code/types"

export { COMPACT_CONDENSE_THRESHOLD_PERCENT }

/**
 * The global condense percent a request uses. Under the compact profile it is capped at
 * COMPACT_CONDENSE_THRESHOLD_PERCENT (`ExecutionPolicy.condenseThresholdCeiling`): the stored
 * global setting cannot be told apart from its default (100, "never by percentage"), so a lower
 * global value still wins and a valid per-profile threshold still overrides both
 * (resolveCondenseThreshold). Off the compact profile it is the global percent unchanged.
 */
export function resolveGlobalCondensePercent(globalPercent: number, compact: boolean): number {
	const ceiling = resolveExecutionPolicy({ compactProfile: compact }).condenseThresholdCeiling
	return ceiling !== undefined ? Math.min(globalPercent, ceiling) : globalPercent
}
