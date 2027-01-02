import { ApiMessage } from "../../core/task-persistence/apiMessages"

const REMOVED_IMAGE_NOTE = { type: "text" as const, text: "[Referenced image in conversation]" }

function countImagesInContent(content: unknown): number {
	if (!Array.isArray(content)) {
		return 0
	}

	let count = 0
	for (const block of content) {
		if (!block || typeof block !== "object") {
			continue
		}
		if (block.type === "image") {
			count++
		} else if (block.type === "tool_result" && Array.isArray(block.content)) {
			count += countImagesInContent(block.content)
		}
	}
	return count
}

/**
 * Keeps the newest `maxImages` image blocks of the conversation (see
 * maxImagesForModel: 0 for none, undefined for all) and replaces the older
 * ones by a text note. Traverses both top-level image blocks and image blocks
 * nested inside `tool_result.content` arrays.
 */
export function maybeRemoveImageBlocks(messages: ApiMessage[], maxImages: number | undefined): ApiMessage[] {
	const total = messages.reduce((sum, { content }) => sum + countImagesInContent(content), 0)
	const dropped = maxImages === undefined ? 0 : total - maxImages
	let seen = 0

	const replaceBlock = <T extends { type?: string; content?: unknown }>(block: T): T => {
		if (!block || typeof block !== "object") {
			return block
		}
		if (block.type === "image") {
			seen++
			return seen <= dropped ? (REMOVED_IMAGE_NOTE as unknown as T) : block
		}
		if (block.type === "tool_result" && Array.isArray(block.content)) {
			return {
				...block,
				content: block.content.map((inner) => replaceBlock(inner)),
			}
		}
		return block
	}

	return messages.map((message) => ({
		...message,
		content: Array.isArray(message.content) ? message.content.map((block) => replaceBlock(block)) : message.content,
	}))
}
