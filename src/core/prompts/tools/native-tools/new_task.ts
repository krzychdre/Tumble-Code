import type OpenAI from "openai"

/** Shared by the tools that start a subtask, so the parent picks a mode that can finish the job. */
export const SUBTASK_MODE_ABILITIES = `Choose a mode that can do the whole job: the MODES list says which modes cannot edit files or run commands. A subtask that must save a file, for example a report, needs a mode that can edit files. A mode that cannot returns the full text in its result, and saving it is then your job, so do not tell that subtask to write files.`

const NEW_TASK_DESCRIPTION = `Create a new task instance in the chosen mode using your provided message and initial todo list (if required).

Each new task is a whole separate conversation with its own full system prompt and context. Delegate only work that genuinely needs a different mode or a fresh context. Steps you can do in your current mode belong on your own todo list, not in a subtask. A subtask cannot start another subtask in its own mode (it would have the same model and tools), and delegation chains have a depth limit.

${SUBTASK_MODE_ABILITIES}

CRITICAL: This tool MUST be called alone. Do NOT call this tool alongside other tools in the same message turn. If you need to gather information before delegating, use other tools in a separate turn first, then call new_task by itself in the next turn.`

const MODE_PARAMETER_DESCRIPTION = `Slug of the mode to begin the new task in (e.g., code, debug, architect)`

const MESSAGE_PARAMETER_DESCRIPTION = `Initial user instructions or context for the new task`

const TODOS_PARAMETER_DESCRIPTION = `Optional initial todo list written as a markdown checklist; required when the workspace mandates todos`

export default {
	type: "function",
	function: {
		name: "new_task",
		description: NEW_TASK_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				mode: {
					type: "string",
					description: MODE_PARAMETER_DESCRIPTION,
				},
				message: {
					type: "string",
					description: MESSAGE_PARAMETER_DESCRIPTION,
				},
				todos: {
					type: ["string", "null"],
					description: TODOS_PARAMETER_DESCRIPTION,
				},
			},
			required: ["mode", "message", "todos"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
