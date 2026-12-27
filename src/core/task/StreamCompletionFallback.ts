import type { Anthropic } from "@anthropic-ai/sdk"

import { logger } from "../../utils/logging"
import type { Task } from "./Task"
import type { TaskAskSay } from "./TaskAskSay"
import type { TaskMessageLog } from "./TaskMessageLog"
import type { TaskStreamProcessor } from "./TaskStreamProcessor"
import type {
	TaskAbortFlagAccess,
	TaskCloudSyncTimestampsAccess,
	TaskClineMessagesAccess,
	TaskIdAccess,
	TaskProviderRefAccess,
} from "./access-groups"

export interface StreamCompletionFallbackAccess
	extends
		TaskIdAccess,
		TaskProviderRefAccess,
		TaskAbortFlagAccess,
		TaskClineMessagesAccess,
		TaskCloudSyncTimestampsAccess {
	instanceId: string
	isPaused: boolean
	userMessageContent: (Anthropic.TextBlockParam | Anthropic.ImageBlockParam | Anthropic.ToolResultBlockParam)[]
	streamProcessor: TaskStreamProcessor
	history: TaskMessageLog
	askSay: TaskAskSay
}

/**
 * The reminder a text-only turn gets while the task has background
 * subagents running or results it has not read; undefined otherwise.
 */
export function backgroundSubagentsReminder(access: StreamCompletionFallbackAccess): string | undefined {
	const subagents = access.providerRef.deref()?.backgroundSubagents
	if (!subagents?.hasWork(access.taskId)) {
		return undefined
	}
	const running = subagents.running(access.taskId).length
	const unread = subagents.unreadCount(access.taskId)
	return (
		`The user can read your message. Your subagents are not done: ${running} still running, ` +
		`${unread} result(s) not read yet. Call wait_for_subagents to collect their results. ` +
		"Do not call attempt_completion before every subagent has reported."
	)
}

/**
 * Relabel this turn's trailing finalized `text` say as the `completion_result`
 * say, in place. Same ts, so the webview swaps the row instead of appending one.
 */
async function relabelStreamedTextAsCompletion(access: StreamCompletionFallbackAccess): Promise<string | undefined> {
	const messages = access.clineMessages

	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]

		if (message.type === "say" && message.say === "api_req_started") {
			return undefined
		}

		if (message.type !== "say" || message.say !== "text") {
			continue
		}

		if (message.partial || !message.text?.trim()) {
			return undefined
		}

		message.say = "completion_result"

		// Forget the `text` revision so the cloud receives the updated `completion_result` row.
		access.cloudSyncedMessageTimestamps.delete(message.ts)

		await access.history.saveClineMessages()
		await access.history.updateClineMessage(message)

		return message.text
	}

	return undefined
}

/**
 * Treat a text-only assistant response as the completion result by running the
 * real AttemptCompletionTool with the turn's relabelled streamed text.
 */
export async function tryTextCompletionFallback(
	access: StreamCompletionFallbackAccess,
	task: Task,
): Promise<"completed" | "feedback" | "skipped"> {
	const streamedText = access.streamProcessor.assistantMessage.trim()
	if (!streamedText || access.isPaused || access.abort) {
		return "skipped"
	}

	// Only a `pending` todo blocks completion; weak models routinely leave the last
	// delivery item `in_progress` while outputting the final answer.
	const todoList = task.todoList
	if (Array.isArray(todoList) && todoList.some((todo) => todo?.status === "pending")) {
		return "skipped"
	}

	const pushToolResult = (content: string | Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam>) => {
		if (typeof content === "string") {
			if (content) {
				access.userMessageContent.push({ type: "text", text: content })
			}
		} else if (Array.isArray(content)) {
			access.userMessageContent.push(...content)
		}
	}

	try {
		const { attemptCompletionTool } = await import("../tools/AttemptCompletionTool")

		const result = (await relabelStreamedTextAsCompletion(access)) ?? streamedText

		await attemptCompletionTool.execute({ result }, task, {
			askApproval: async () => true,
			handleError: async (action: string, error: Error) => {
				await access.askSay.say("error", `Error ${action}: ${error.message}`)
			},
			pushToolResult,
			askFinishSubTaskApproval: async () => {
				const { response } = await access.askSay.ask("tool", JSON.stringify({ tool: "finishTask" }), false)
				return response === "yesButtonClicked"
			},
			toolDescription: () => "attempt_completion (text-only completion fallback)",
		})
	} catch (error) {
		logger.error(
			`[Task#${access.taskId}.${access.instanceId}] text-completion fallback failed: ${error instanceof Error ? error.message : String(error)}`,
		)
		return "skipped"
	}

	return access.userMessageContent.length > 0 ? "feedback" : "completed"
}
