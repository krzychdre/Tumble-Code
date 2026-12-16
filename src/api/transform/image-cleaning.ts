import { ApiMessage } from "../../core/task-persistence/apiMessages"

/**
 * Keeps the newest `maxImages` image blocks of the conversation (see
 * maxImagesForModel: 0 for none, undefined for all) and replaces the older
 * ones by a text note.
 */
export function maybeRemoveImageBlocks(messages: ApiMessage[], maxImages: number | undefined): ApiMessage[] {
	const total = messages.flatMap(({ content }) =>
		Array.isArray(content) ? content.filter((block) => block.type === "image") : [],
	).length
	const dropped = maxImages === undefined ? 0 : total - maxImages
	let seen = 0
	return messages.map((message) => ({
		...message,
		content: Array.isArray(message.content)
			? message.content.map((block) => {
					if (block.type !== "image") {
						return block
					}
					seen++
					return seen <= dropped
						? { type: "text" as const, text: "[Referenced image in conversation]" }
						: block
				})
			: message.content,
	}))
}
