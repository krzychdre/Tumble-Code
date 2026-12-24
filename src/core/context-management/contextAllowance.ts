import { ANTHROPIC_DEFAULT_MAX_TOKENS } from "@tumble-code/types"

/**
 * Default percentage of the context window to use as a buffer when deciding when to truncate.
 * Used by Context Management to determine when to trigger condensation or (fallback) sliding window truncation.
 */
export const TOKEN_BUFFER_PERCENTAGE = 0.1

/** Input tokens one request may use: the context window without the buffer and the room for the response. */
export function allowedContextTokens(contextWindow: number, maxTokens: number | null | undefined): number {
	return contextWindow * (1 - TOKEN_BUFFER_PERCENTAGE) - (maxTokens || ANTHROPIC_DEFAULT_MAX_TOKENS)
}
