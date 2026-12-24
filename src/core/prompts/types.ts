import type { CliDisplay, CustomModePrompts, ModeConfig } from "@tumble-code/types"

import type { McpHub } from "../../services/mcp/McpHub"
import type { SkillsManager } from "../../services/skills/SkillsManager"
import type { Mode } from "../../shared/modes"

/**
 * Settings passed to system prompt generation functions
 */
export interface SystemPromptSettings {
	todoListEnabled: boolean
	useAgentRules: boolean
	/** When true, recursively discover and load .roo/rules from subdirectories */
	enableSubfolderRules?: boolean
	newTaskRequireTodos: boolean
	/** When true, model should hide vendor/company identity in responses */
	isStealthModel?: boolean
	/**
	 * Slim toolset flags, read from the ACTIVE API profile (not global settings).
	 * They must reach the prompt because the prompt's MCP sections have to match
	 * the tool array exactly: advertising an MCP server the model has no schema
	 * for is the classic weak-model trap.
	 */
	slimToolset?: boolean
	slimHidesMcp?: boolean
	/**
	 * The compact profile flag of the profile that SERVES the request (the
	 * task's own `apiConfiguration` on the live path), resolved by the caller
	 * through `SystemPromptSource.compactProfile`. Read it with
	 * `isCompactProfile(settings)` from `@tumble-code/types`; anything but `true`
	 * means the prompt must stay byte-identical to a build without the flag.
	 */
	compactProfile?: boolean
	/**
	 * The task was delegated by a parent (`new_task` or `run_parallel_tasks`):
	 * the prompt states the subtask contract and leaves out the memory-writing
	 * instructions, which are about learning from a conversation with the user.
	 */
	isSubtask?: boolean
	/** Set for a parallel subagent: its parent's directory, which the subagent's git worktree is a copy of. */
	mainDirectory?: string
	/**
	 * Tool names the request removes on top of the mode's groups (the user's
	 * `disabledTools`, the model's `excludedTools`, the removals of a
	 * delegated task). TOOLS IN THIS MODE reads it so it never suggests `new_task` or
	 * `switch_mode` when the tool array does not carry them.
	 */
	removedTools?: string[]
	/**
	 * What the CLI's terminal UI shows of a reply (`ROO_CLI_DISPLAY`); unset in
	 * VS Code and in the CLI's print and JSON runs, where the prompt does not
	 * mention it.
	 */
	cliDisplay?: CliDisplay
	/**
	 * The user's interface collapses thinking blocks (`reasoningBlockCollapsed`):
	 * the prompt asks for one visible sentence saying what the thinking concluded.
	 */
	reasoningCollapsed?: boolean
}

/**
 * Everything `SYSTEM_PROMPT` reads, as one object.
 *
 * Production callers do not fill this by hand: they describe their request with
 * a `SystemPromptSource` and call `buildSystemPromptInput` (system-prompt-input.ts),
 * so the "copy system prompt" preview and the live request cannot drift apart.
 */
export interface SystemPromptOptions {
	cwd: string
	/** Mode slug; an unknown slug falls back to the first built-in mode. Defaults to the default mode. */
	mode?: Mode
	/** Present only when MCP is enabled; the prompt's MCP sections read their servers from it. */
	mcpHub?: McpHub
	customModePrompts?: CustomModePrompts
	customModes?: ModeConfig[]
	globalCustomInstructions?: string
	/** Reply language; defaults to the VS Code display language. */
	language?: string
	rooIgnoreInstructions?: string
	settings?: SystemPromptSettings
	skillsManager?: SkillsManager
	/** Deferred tools the task already loaded; they drop out of the deferred-tools catalog. */
	materializedDeferredTools?: ReadonlySet<string>
	/** MEMORY.md as `readMemoryIndex` returned it, "" for none. */
	memoryIndex: string
}
