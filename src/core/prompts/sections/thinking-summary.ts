/**
 * Asks for one sentence to the user after the model's thinking, while the
 * interface collapses thinking blocks (`reasoningBlockCollapsed`, on by
 * default; the CLI does not mirror it and so always takes the default).
 */
export function getThinkingSummarySection(reasoningCollapsed: boolean | undefined): string {
	if (!reasoningCollapsed) {
		return ""
	}
	return `====

PROGRESS SENTENCE

In a round where you thought first or change your plan, write one full sentence to the user before you call a tool: what you found out and what you do next. Name the file, error or decision.
Example: "The test fails because the cache key ignores the language, so I am fixing the key in cache.ts."`
}
