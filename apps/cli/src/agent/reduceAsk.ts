/**
 * Reduction logic for extension "ask" messages in the CLI transcript reducer.
 */

import { parseFollowUpData, type ClineAsk, type TodoItem, type UsableSuggestion } from "@tumble-code/types"

import type { ToolData } from "../ui/types.js"
import { extractToolData, formatToolAskMessage, parseTodosFromToolInfo } from "../ui/utils/tools.js"
import { parseMcpAsk } from "../lib/utils/mcp-ask.js"
import type { Reduction } from "./streamMerge.js"

/**
 * Map an extension "ask" message to a dialog, a row, or nothing. An
 * `answered` ask (auto-approved, or one that took a queued message) waits for
 * nobody: it is neither a dialog nor the end of the task.
 */
export function reduceAsk(
	r: Reduction,
	ts: number,
	ask: ClineAsk,
	text: string,
	partial: boolean,
	isLast: boolean,
	answered: boolean,
): void {
	const messageId = ts.toString()

	if (partial) {
		return
	}

	if (r.hasSeen(messageId)) {
		return
	}

	if (ask === "command_output") {
		r.markSeen(messageId)
		return
	}

	// resume_task and resume_completed_task: stop loading and show the normal
	// text input, without a pending ask, so the user types a new message.
	if (ask === "resume_task" || ask === "resume_completed_task") {
		r.markSeen(messageId)
		r.setLoading(false)
		// A task has been started, so the next message continues it instead of
		// starting a brand new task via runTask.
		r.emit({ type: "setHasStartedTask", started: true })
		// Ready for interaction: the historical messages were already shown by
		// the state processing.
		r.setIsResumingTask(false)
		return
	}

	if (ask === "completion_result") {
		r.markSeen(messageId)
		if (!answered) {
			r.emit({ type: "setComplete", complete: true })
			r.setLoading(false)
		}

		// Parse the completion result and add a row for CompletionTool to render.
		try {
			const completionInfo = JSON.parse(text) as Record<string, unknown>
			const toolData: ToolData = {
				tool: "attempt_completion",
				result: completionInfo.result as string | undefined,
				content: completionInfo.result as string | undefined,
			}

			r.addMessage({
				id: messageId,
				role: "tool",
				content: text,
				toolName: "attempt_completion",
				originalType: ask,
				toolData,
			})
		} catch {
			// If parsing fails, still add a basic completion row.
			r.addMessage({
				id: messageId,
				role: "tool",
				content: text || "Task completed",
				toolName: "attempt_completion",
				originalType: ask,
				toolData: {
					tool: "attempt_completion",
					content: text,
				},
			})
		}
		return
	}

	if (ask === "use_mcp_server") {
		r.pendingMcp = parseMcpAsk(text)
	}

	// Track the pending command BEFORE the auto-approve handling, so the
	// command text reaches the command_output row that follows.
	if (ask === "command") {
		r.pendingCommand = text
		// A new execution starts here, so its output must open a new row
		// instead of being appended to the previous command's row.
		r.commandRowId = null
	}

	// api_req_failed is not an action to approve: with auto-approval on the
	// core asks it only for errors a retry cannot fix (401, 403, 404), so even
	// in "allow" mode it gets the Retry dialog instead of being printed and
	// left unanswered.
	if (r.options.nonInteractive && ask !== "followup" && ask !== "api_req_failed") {
		r.markSeen(messageId)

		// An approved command is not a message of its own. The command text is
		// already on its way to the `Bash(…)` row that `CommandTool` builds from
		// the `say: command_output` that follows (via `pendingCommand`, set
		// above), so adding it here as assistant prose printed the same command
		// twice, and rendered as a bare bullet whenever the command contained a
		// pipe. Interactive mode never had this row either: there the ask
		// becomes the approval dialog and disappears once answered (plan:
		// 2026-09-22 empty bullets in the CLI transcript).
		if (ask === "command") {
			return
		}

		// Same for an approved MCP call: its row is built from the
		// `say: mcp_server_response` that follows (via `pendingMcp`), instead of
		// printing the ask's raw JSON as assistant prose.
		if (ask === "use_mcp_server") {
			return
		}

		if (ask === "tool") {
			let toolName: string | undefined
			let formattedContent = text || ""
			let toolData: ToolData | undefined
			let todos: TodoItem[] | undefined
			let previousTodos: TodoItem[] | undefined

			try {
				const toolInfo = JSON.parse(text) as Record<string, unknown>
				toolName = toolInfo.tool as string
				formattedContent = formatToolAskMessage(toolInfo)
				// Structured toolData for rich rendering.
				toolData = extractToolData(toolInfo)

				// update_todo_list: keep the list on the row and in the transcript.
				if (toolName === "update_todo_list" || toolName === "updateTodoList") {
					const parsedTodos = parseTodosFromToolInfo(toolInfo)
					if (parsedTodos && parsedTodos.length > 0) {
						todos = parsedTodos
						// Capture the previous todos before updating them.
						previousTodos = [...r.currentTodos]
						r.setTodos(parsedTodos)
					}
				}
			} catch {
				// Use the raw text if it is not valid JSON.
			}

			r.addMessage({
				id: messageId,
				role: "tool",
				content: formattedContent,
				toolName,
				originalType: ask,
				toolData,
				todos,
				previousTodos,
			})
		} else {
			r.addMessage({
				id: messageId,
				role: "assistant",
				content: text || "",
				originalType: ask,
			})
		}
		return
	}

	r.markSeen(messageId)

	// Only the ask the transcript ends with is a question. A state push
	// replays the whole history (a resumed task, every new message), and the
	// core waits only on its last message, as the client's agent state reads
	// it (detectAgentState): an older ask was answered long ago.
	if (!isLast || answered) {
		return
	}

	let suggestions: UsableSuggestion[] | undefined
	let questionText = text

	if (ask === "followup") {
		// The rule shared with the webview: suggestions without a usable answer
		// would render as empty rows and could be sent as the reply.
		const followUp = parseFollowUpData(text)
		questionText = followUp.question || text
		suggestions = followUp.suggestions
	}

	r.emit({
		type: "setPendingAsk",
		ask: {
			id: messageId,
			type: ask,
			content: questionText,
			suggestions,
		},
	})
}
