import { ApiMessage } from "../../core/task-persistence/apiMessages"

/** Replaces image blocks by a text note for a model that takes no images (see modelSeesImages). */
export function maybeRemoveImageBlocks(messages: ApiMessage[], supportsImages: boolean): ApiMessage[] {
	return messages.map((message) => {
		// Handle array content (could contain image blocks).
		let { content } = message
		if (Array.isArray(content)) {
			if (!supportsImages) {
				// Convert image blocks to text descriptions.
				content = content.map((block) => {
					if (block.type === "image") {
						// Convert image blocks to text descriptions.
						// Note: We can't access the actual image content/url due to API limitations,
						// but we can indicate that an image was present in the conversation.
						return {
							type: "text",
							text: "[Referenced image in conversation]",
						}
					}
					return block
				})
			}
		}
		return { ...message, content }
	})
}
