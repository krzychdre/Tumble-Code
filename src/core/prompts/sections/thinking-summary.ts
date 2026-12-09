/**
 * Asks for one visible sentence after the model's thinking, when the user's
 * interface collapses thinking blocks (`reasoningBlockCollapsed`, on by
 * default; the CLI does not mirror it and so always takes the default, which
 * matches its own collapsed "Thinking" row).
 *
 * With the block collapsed the user sees only a "Thinking" row and then a tool
 * call, with no idea what the model concluded. The sentence is the one short
 * sentence both brevity rules (Output Efficiency, the compact head) already
 * allow before a tool call, so the section names no other section and works in
 * both prompts.
 */
export function getThinkingSummarySection(reasoningCollapsed: boolean | undefined): string {
	if (!reasoningCollapsed) {
		return ""
	}
	return `====

THINKING SUMMARY

The user cannot see your thinking: the interface hides it. So after you think, your visible text MUST start with ONE sentence that tells the user what you found out or what you are doing now, and why.
- Write a full sentence in the language of your replies. Name the concrete file, error or decision. Use no abbreviation or technical term the user has not used.
- This sentence is your one short sentence before a tool call. Do not add a second one.
- Good: "The test fails because the cache key ignores the language, so I am fixing how cache.ts builds the key."
- Bad: "Analyzing." or "Now I will read the file." They tell the user nothing.
- Skip the sentence when you did not think first, or when your reply itself already gives the result.`
}
