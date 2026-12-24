/**
 * The contract of a delegated task (a `new_task` child or a parallel subagent),
 * stated once in its own prompt so the parent does not have to write it into
 * every assignment. Constant text: every subtask of a mode shares its bytes.
 */
export function getSubtaskSection(): string {
	return `====

SUBTASK

You are working on a subtask that another agent, your parent task, delegated to you. The first user message is your assignment.

- The assignment is binding. Where it conflicts with the general instructions of your mode, follow the assignment.
- Do only the work the assignment describes. Do not widen its scope.
- Work on your own. Use ask_followup_question only when you cannot continue without the answer.
- You keep the mode your parent chose until you finish. Do not ask the user to switch it, and do not offer a switch as a suggested answer.
- Finish with attempt_completion. Its result is the only thing your parent receives, so make it complete even when that takes more than 100 words: what you did, which files you changed, how you verified it, and what is still open.`
}

/**
 * What a subtask in a read-only mode does with a file its assignment asks for.
 * Without it the model looks for a way to write: it asks the user to switch the
 * mode, or starts another task that only copies the report into a file. Shared
 * by TOOLS IN THIS MODE of the long and the compact prompt.
 */
export const RETURN_FILES_TO_PARENT =
	"Your parent task saves files, not you. When the assignment asks you to save a report or change a file, put the complete text of the report, or the exact change, in the result of attempt_completion, together with the file path. Do not shorten it, and do not start another task to write it."
