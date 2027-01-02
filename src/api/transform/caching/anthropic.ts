import OpenAI from "openai"

export type EphemeralCacheControl = { cache_control: { type: "ephemeral" } }

/** A copy of `part` with an ephemeral `cache_control` marker attached. */
export function withEphemeralCache<T extends object>(part: T): T & EphemeralCacheControl {
	return { ...part, cache_control: { type: "ephemeral" } }
}

/**
 * Adds Anthropic-style `cache_control: { type: "ephemeral" }` breakpoints to the
 * last two user messages in an OpenAI Chat Completions message list.
 *
 * Options control the small per-provider differences:
 * - `normalizeAllUserMessages`: wrap string content on every user message into a text-part array.
 * - `skipImageUrlLastPart`: when a user message's content is an array, mark only the last element
 *   and skip it if it is an `image_url` part (LiteLLM). Otherwise mark the last text part, appending
 *   a placeholder `"..."` text part when none exists.
 */
export function markUserMessagesForCaching(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	options?: { normalizeAllUserMessages?: boolean; skipImageUrlLastPart?: boolean },
): void {
	if (options?.normalizeAllUserMessages) {
		for (const msg of messages) {
			if (msg.role === "user" && typeof msg.content === "string") {
				msg.content = [{ type: "text", text: msg.content }]
			}
		}
	}

	// Add `cache_control: ephemeral` to the last two user messages.
	// (Note: this works because we only ever add one user message at a
	// time, but if we added multiple we'd need to mark the user message
	// before the last assistant message.)
	messages
		.filter((msg) => msg.role === "user")
		.slice(-2)
		.forEach((msg) => {
			if (typeof msg.content === "string") {
				msg.content = [withEphemeralCache({ type: "text" as const, text: msg.content })]
				return
			}

			if (!Array.isArray(msg.content)) {
				return
			}

			if (options?.skipImageUrlLastPart) {
				const lastIndex = msg.content.length - 1
				if (lastIndex >= 0 && msg.content[lastIndex].type !== "image_url") {
					msg.content = msg.content.map((part, idx) => (idx === lastIndex ? withEphemeralCache(part) : part))
				}
				return
			}

			// NOTE: This is fine since env details will always be added
			// at the end. But if it wasn't there, and the user added a
			// image_url type message, it would pop a text part before
			// it and then move it after to the end.
			let lastTextIndex = -1
			for (let i = msg.content.length - 1; i >= 0; i--) {
				if (msg.content[i].type === "text") {
					lastTextIndex = i
					break
				}
			}

			if (lastTextIndex === -1) {
				msg.content = [...msg.content, withEphemeralCache({ type: "text" as const, text: "..." })]
			} else {
				const copy = msg.content.slice()
				copy[lastTextIndex] = withEphemeralCache(copy[lastTextIndex])
				msg.content = copy
			}
		})
}

export function addCacheBreakpoints(systemPrompt: string, messages: OpenAI.Chat.ChatCompletionMessageParam[]) {
	messages[0] = {
		role: "system",
		content: [withEphemeralCache({ type: "text" as const, text: systemPrompt })],
	}

	markUserMessagesForCaching(messages, { normalizeAllUserMessages: true })
}
