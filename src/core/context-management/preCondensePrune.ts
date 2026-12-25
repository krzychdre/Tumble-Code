import { MAX_CONDENSE_THRESHOLD, MIN_CONDENSE_THRESHOLD } from "../condense"
import { allowedContextTokens } from "./contextAllowance"
import { logger } from "../../utils/logging"

/**
 * Fraction of the effective condense threshold (or allowed context window when
 * auto-condense is off) at which silent, $0-cost pre-condense pruning begins.
 * Moving old bulky tool outputs to `read_artifact` before hitting 100% delays
 * or avoids the LLM summary and never shows a condense spinner.
 */
export const PRE_CONDENSE_PRUNE_RATIO = 0.75

/**
 * The condense threshold (percent of the context window) for one profile: its own value when
 * it is within MIN_CONDENSE_THRESHOLD..MAX_CONDENSE_THRESHOLD, otherwise the global percent.
 * A profile value of -1 means "inherit the global setting"; a missing value does the same.
 * Any other value out of range is ignored, with a warning when `warnOnInvalid` is set (the
 * request path warns once, the pre-check does not repeat it).
 */
export function resolveCondenseThreshold(
	profileThresholds: Record<string, number>,
	profileId: string,
	globalPercent: number,
	warnOnInvalid = false,
): number {
	const profileThreshold = profileThresholds[profileId]
	if (profileThreshold === undefined || profileThreshold === -1) {
		return globalPercent
	}
	if (profileThreshold >= MIN_CONDENSE_THRESHOLD && profileThreshold <= MAX_CONDENSE_THRESHOLD) {
		return profileThreshold
	}
	if (warnOnInvalid) {
		logger.warn(
			`Invalid profile threshold ${profileThreshold} for profile "${profileId}". Using global default of ${globalPercent}%`,
		)
	}
	return globalPercent
}

export interface PreCondensePruneBandOptions {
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
 * True when context usage has reached the soft pre-condense band
 * (`>= PRE_CONDENSE_PRUNE_RATIO` of the effective threshold or allowed window).
 */
export function isInPreCondensePruneBand({
	totalTokens,
	contextWindow,
	maxTokens,
	autoCondenseContext,
	autoCondenseContextPercent,
	profileThresholds,
	currentProfileId,
	lastMessageTokens,
}: PreCondensePruneBandOptions): boolean {
	if (contextWindow <= 0) {
		return false
	}
	const prevContextTokens = totalTokens + lastMessageTokens
	if (autoCondenseContext) {
		const effectiveThreshold = resolveCondenseThreshold(
			profileThresholds,
			currentProfileId,
			autoCondenseContextPercent,
		)
		const contextPercent = (100 * prevContextTokens) / contextWindow
		return contextPercent >= effectiveThreshold * PRE_CONDENSE_PRUNE_RATIO
	}
	const allowedTokens = allowedContextTokens(contextWindow, maxTokens)
	return prevContextTokens >= allowedTokens * PRE_CONDENSE_PRUNE_RATIO
}
