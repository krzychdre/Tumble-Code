import type { ClineMessage } from "@tumble-code/types"

import type { ApiMessage } from "../task-persistence"
import { validateAndFixToolResultIds } from "../task/validateToolResultIds"

/**
 * Pure helpers over a parent task's persisted messages, shared by the
 * delegation paths in DelegationService (reattach and complete). They take
 * plain arrays so they can be tested without a provider.
 */

interface ApiMessageLike {
	role?: unknown
	content?: unknown
}

interface ContentBlockLike {
	type?: unknown
	name?: unknown
	id?: unknown
	tool_use_id?: unknown
}

function blocksOf(message: ApiMessageLike | undefined): ContentBlockLike[] | undefined {
	return Array.isArray(message?.content) ? (message.content as ContentBlockLike[]) : undefined
}

/**
 * Scans backward for the most recent assistant `new_task` tool_use.
 *
 * Only the first `new_task` block of each assistant message is considered;
 * if that block has no id the scan continues with earlier messages. This
 * matches the loops the delegation code used before the extraction.
 */
export function findLastNewTaskToolUse(
	messages: readonly ApiMessageLike[],
): { toolUseId: string; messageIndex: number } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		const blocks = blocksOf(message)
		if (message?.role !== "assistant" || !blocks) {
			continue
		}
		const block = blocks.find((b) => b?.type === "tool_use" && b.name === "new_task")
		if (block && typeof block.id === "string" && block.id) {
			return { toolUseId: block.id, messageIndex: i }
		}
	}
	return undefined
}

/**
 * True when a user message at or after `fromIndex` carries a `tool_result`
 * answering `toolUseId`.
 */
export function hasToolResultFor(messages: readonly ApiMessageLike[], toolUseId: string, fromIndex = 0): boolean {
	for (let i = Math.max(0, fromIndex); i < messages.length; i++) {
		const message = messages[i]
		const blocks = blocksOf(message)
		if (message?.role !== "user" || !blocks) {
			continue
		}
		if (blocks.some((b) => b?.type === "tool_result" && b.tool_use_id === toolUseId)) {
			return true
		}
	}
	return false
}

/** The text a parent receives when its delegated subtask completes; `notes` from childReportNotes. */
export function formatSubtaskResult(childTaskId: string, completionResultSummary: string, notes: string): string {
	const result = `Subtask ${childTaskId} completed.\n\nResult:\n${completionResultSummary}`
	return notes ? `${result}\n\n${notes}` : result
}

/**
 * Pure, idempotent injection of a completed child's result into the parent's
 * UI (`subtask_result`) and API (`tool_result` or plain-text fallback) message
 * arrays. Does not mutate the input arrays or messages.
 */
export function injectSubtaskResultIntoParentHistories(params: {
	parentClineMessages: readonly ClineMessage[]
	parentApiMessages: readonly ApiMessage[]
	childTaskId: string
	completionResultSummary: string
	notes: string
	ts?: number
}): {
	parentClineMessages: ClineMessage[]
	parentApiMessages: ApiMessage[]
} {
	const { childTaskId, completionResultSummary, notes, ts = Date.now() } = params
	const parentClineMessages = [...params.parentClineMessages]
	const parentApiMessages = [...params.parentApiMessages]

	const subtaskUiMessage: ClineMessage = {
		type: "say",
		say: "subtask_result",
		text: completionResultSummary,
		ts,
	}
	const lastParentClineMessage = parentClineMessages.at(-1)
	if (
		lastParentClineMessage?.type !== "say" ||
		lastParentClineMessage.say !== "subtask_result" ||
		lastParentClineMessage.text !== completionResultSummary
	) {
		parentClineMessages.push(subtaskUiMessage)
	}

	const toolUseId = findLastNewTaskToolUse(parentApiMessages)?.toolUseId
	const subtaskResultText = formatSubtaskResult(childTaskId, completionResultSummary, notes)

	if (toolUseId) {
		// Preferred: if the parent history contains the native tool_use for new_task,
		// inject a matching tool_result for the Anthropic message contract:
		// user → assistant (tool_use) → user (tool_result)
		const lastMsg = parentApiMessages[parentApiMessages.length - 1]
		let alreadyHasToolResult = false

		if (lastMsg?.role === "user" && Array.isArray(lastMsg.content)) {
			const matchIndex = lastMsg.content.findIndex(
				(block) => block.type === "tool_result" && block.tool_use_id === toolUseId,
			)
			if (matchIndex !== -1) {
				const updatedContent = lastMsg.content.map((block, index) =>
					index === matchIndex && block.type === "tool_result"
						? { ...block, content: subtaskResultText }
						: block,
				)
				parentApiMessages[parentApiMessages.length - 1] = {
					...lastMsg,
					content: updatedContent,
				}
				alreadyHasToolResult = true
			}
		}

		if (!alreadyHasToolResult) {
			parentApiMessages.push({
				role: "user",
				content: [
					{
						type: "tool_result" as const,
						tool_use_id: toolUseId,
						content: subtaskResultText,
					},
				],
				ts,
			})
		}

		// Validate the newly injected tool_result against the preceding assistant message.
		const lastMessage = parentApiMessages[parentApiMessages.length - 1]
		if (lastMessage?.role === "user") {
			parentApiMessages[parentApiMessages.length - 1] = validateAndFixToolResultIds(
				lastMessage,
				parentApiMessages.slice(0, -1),
			)
		}
	} else {
		// No corresponding tool_use in the parent API history: fall back to a plain user note.
		const lastParentApiMessage = parentApiMessages.at(-1)
		const alreadyHasFallback =
			lastParentApiMessage?.role === "user" &&
			Array.isArray(lastParentApiMessage.content) &&
			lastParentApiMessage.content.some(
				(block: { type?: string; text?: string }) => block.type === "text" && block.text === subtaskResultText,
			)
		if (!alreadyHasFallback) {
			parentApiMessages.push({
				role: "user",
				content: [
					{
						type: "text" as const,
						text: subtaskResultText,
					},
				],
				ts,
			})
		}
	}

	return { parentClineMessages, parentApiMessages }
}
