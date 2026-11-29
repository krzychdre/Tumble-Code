import { z } from "zod"

/**
 * Artifact Spill Constants
 *
 * Bounds and defaults for the generic tool-result spill policy: when a tool
 * result is larger than `maxInlineToolResultBytes`, the full text is persisted
 * as a task artifact and only a head/tail preview stays in the conversation.
 */
export const ARTIFACT_SPILL_DEFAULTS = {
	/** Smallest useful inline budget; below this even a preview would not fit. */
	MIN_INLINE_TOOL_RESULT_BYTES: 4096,
	/** Upper bound, mostly an escape hatch for users with huge context windows. */
	MAX_INLINE_TOOL_RESULT_BYTES: 1024 * 1024,
	/** Inline budget for a single tool result when the model's context window is unknown: 24 KB. */
	DEFAULT_INLINE_TOOL_RESULT_BYTES: 24 * 1024,
	/** Budget per token of context window when the user set none: 4 bytes per token x 5%. */
	INLINE_BYTES_PER_CONTEXT_TOKEN: 0.2,
	/** Lines kept from the start of a spilled result. */
	PREVIEW_HEAD_LINES: 60,
	/** Lines kept from the end of a spilled result. */
	PREVIEW_TAIL_LINES: 60,
} as const

/**
 * ArtifactSpillSettings
 *
 * Global (not per-profile) settings merged into `globalSettingsSchema`, in the
 * same flat style as the web-tool settings so they travel through the generic
 * global-state plumbing without a bespoke message channel.
 */
export const artifactSpillSettingsSchema = z.object({
	/**
	 * Maximum bytes of a single tool result that stay inline in the
	 * conversation. Larger results are saved as an artifact and replaced with a
	 * head/tail preview that cites the artifact id. Unset means "follow the
	 * model's context window" (`resolveMaxInlineToolResultBytes`).
	 */
	maxInlineToolResultBytes: z
		.number()
		.min(ARTIFACT_SPILL_DEFAULTS.MIN_INLINE_TOOL_RESULT_BYTES)
		.max(ARTIFACT_SPILL_DEFAULTS.MAX_INLINE_TOOL_RESULT_BYTES)
		.optional(),
})

export type ArtifactSpillSettings = z.infer<typeof artifactSpillSettingsSchema>

/**
 * The inline budget for a task: the explicit setting when the user set one,
 * otherwise 5% of the model's context window at about 4 bytes per token, and
 * the default when the window is unknown (0). Always clamped to the bounds,
 * so a corrupted setting can never disable the policy.
 */
export const resolveMaxInlineToolResultBytes = (configured: number | undefined, contextWindow: number): number => {
	let bytes: number = ARTIFACT_SPILL_DEFAULTS.DEFAULT_INLINE_TOOL_RESULT_BYTES

	if (typeof configured === "number" && Number.isFinite(configured)) {
		bytes = configured
	} else if (contextWindow > 0) {
		bytes = Math.round(contextWindow * ARTIFACT_SPILL_DEFAULTS.INLINE_BYTES_PER_CONTEXT_TOKEN)
	}

	return Math.min(
		Math.max(bytes, ARTIFACT_SPILL_DEFAULTS.MIN_INLINE_TOOL_RESULT_BYTES),
		ARTIFACT_SPILL_DEFAULTS.MAX_INLINE_TOOL_RESULT_BYTES,
	)
}
