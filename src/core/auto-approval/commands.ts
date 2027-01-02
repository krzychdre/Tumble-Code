import { type AnalyzedCommand, analyzeCommand } from "@tumble-code/core/browser"

import { programName, unwrapCommand } from "./commandWrappers"

/**
 * Detect dangerous parameter substitutions that could lead to command execution.
 * These patterns are never auto-approved and always require explicit user approval.
 *
 * Detected patterns:
 * - ${var@P} - Prompt string expansion (interprets escape sequences and executes embedded commands)
 * - ${var@Q} - Quote removal
 * - ${var@E} - Escape sequence expansion
 * - ${var@A} - Assignment statement
 * - ${var@a} - Attribute flags
 * - ${var=value} with escape sequences - Can embed commands via \140 (backtick), \x60, or \u0060
 * - ${!var} - Indirect variable references
 * - <<<$(...) or <<<`...` - Here-strings with command substitution
 * - =(...) - Zsh process substitution that executes commands (array assignments like `var=(...)` are excluded)
 * - *(e:...:) or similar - Zsh glob qualifiers with code execution
 *
 * @param source - The command string to analyze
 * @returns true if dangerous substitution patterns are detected, false otherwise
 */
export function containsDangerousSubstitution(source: string): boolean {
	// Check for dangerous parameter expansion operators that can execute commands
	// ${var@P} - Prompt string expansion (interprets escape sequences and executes embedded commands)
	// ${var@Q} - Quote removal
	// ${var@E} - Escape sequence expansion
	// ${var@A} - Assignment statement
	// ${var@a} - Attribute flags
	const dangerousParameterExpansion = /\$\{[^}]*@[PQEAa][^}]*\}/.test(source)

	// Check for parameter expansions with assignments that could contain escape sequences
	// ${var=value} or ${var:=value} can embed commands via escape sequences like \140 (backtick)
	// Also check for ${var+value}, ${var:-value}, ${var:+value}, ${var:?value}
	const parameterAssignmentWithEscapes =
		/\$\{[^}]*[=+\-?][^}]*\\[0-7]{3}[^}]*\}/.test(source) || // octal escapes
		/\$\{[^}]*[=+\-?][^}]*\\x[0-9a-fA-F]{2}[^}]*\}/.test(source) || // hex escapes
		/\$\{[^}]*[=+\-?][^}]*\\u[0-9a-fA-F]{4}[^}]*\}/.test(source) // unicode escapes

	// Check for indirect variable references that could execute commands
	// ${!var} performs indirect expansion which can be dangerous with crafted variable names
	const indirectExpansion = /\$\{![^}]+\}/.test(source)

	// Check for here-strings with command substitution
	// <<<$(...) or <<<`...` can execute commands
	const hereStringWithSubstitution = /<<<\s*(\$\(|`)/.test(source)

	// Check for zsh process substitution =(...) which executes commands
	// =(...) creates a temporary file containing the output of the command, but executes it
	const zshProcessSubstitution = /(?:(?<=^)|(?<=[\s;|&(<]))=\([^)]+\)/.test(source)

	// Check for zsh glob qualifiers with code execution (e:...:)
	// Patterns like *(e:whoami:) or ?(e:rm -rf /:) execute commands during glob expansion
	// This regex matches patterns like *(e:...:), ?(e:...:), +(e:...:), @(e:...:), !(e:...:)
	const zshGlobQualifier = /[*?+@!]\(e:[^:]+:\)/.test(source)

	// Return true if any dangerous pattern is detected
	return (
		dangerousParameterExpansion ||
		parameterAssignmentWithEscapes ||
		indirectExpansion ||
		hereStringWithSubstitution ||
		zshProcessSubstitution ||
		zshGlobQualifier
	)
}

/**
 * Find the longest matching prefix from a list of prefixes for a given command.
 *
 * This is the core function that implements the "longest prefix match" strategy.
 * It searches through all provided prefixes and returns the longest one that
 * matches the beginning of the command (case-insensitive).
 *
 * **Special Cases:**
 * - Wildcard "*" matches any command but is treated as length 1 for comparison
 * - Empty command or empty prefixes list returns null
 * - Matching is case-insensitive and uses startsWith logic
 *
 * **Examples:**
 * ```typescript
 * findLongestPrefixMatch("git push origin", ["git", "git push"])
 * // Returns "git push" (longer match)
 *
 * findLongestPrefixMatch("npm install", ["*", "npm"])
 * // Returns "npm" (specific match preferred over wildcard)
 *
 * findLongestPrefixMatch("unknown command", ["git", "npm"])
 * // Returns null (no match found)
 * ```
 *
 * @param command - The command to match against
 * @param prefixes - List of prefix patterns to search through
 * @returns The longest matching prefix, or null if no match found
 */
export function findLongestPrefixMatch(command: string, prefixes: string[]): string | null {
	if (!command || !prefixes?.length) {
		return null
	}

	const trimmedCommand = command.trim().toLowerCase()
	let longestMatch: string | null = null

	for (const prefix of prefixes) {
		const lowerPrefix = prefix.toLowerCase()
		// Handle wildcard "*" - it matches any command
		if (lowerPrefix === "*" || trimmedCommand.startsWith(lowerPrefix)) {
			if (!longestMatch || lowerPrefix.length > longestMatch.length) {
				longestMatch = lowerPrefix
			}
		}
	}

	return longestMatch
}

/**
 * Command approval decision types
 */
export type CommandDecision = "auto_approve" | "auto_deny" | "ask_user" | "malformed_command"

/**
 * Unified command validation that implements the longest prefix match rule.
 * Returns a definitive decision for a command based on allowlist and denylist.
 *
 * This is the main entry point for command validation in the Command Denylist feature.
 * It handles complex command chains and applies the longest prefix match strategy
 * to resolve conflicts between allowlist and denylist patterns.
 *
 * **Decision Logic:**
 * 1. **Command Parsing**: Split the command into every command bash runs: chains (&&, ||, ;, |, |&, &),
 *    newlines, and the commands nested in substitutions, groups and unquoted heredoc bodies
 * 2. **Individual Validation**: For each sub-command, apply longest prefix match rule
 * 3. **Aggregation**: Combine decisions using "any denial blocks all" principle
 * 4. **Uncertain split and dangerous substitutions**: never auto-approved
 *
 * **Return Values:**
 * - `"auto_approve"`: All sub-commands are explicitly allowed and no dangerous patterns detected
 * - `"auto_deny"`: At least one sub-command is explicitly denied
 * - `"ask_user"`: Mixed or no matches found, requires user decision, contains dangerous patterns, or uses
 *   syntax the parser cannot split with certainty
 * - `"malformed_command"`: Command contains an unterminated quote -- a shell syntax error that must not be auto-approved
 *
 * **Examples:**
 * ```typescript
 * // Simple approval
 * getCommandDecision("git status", ["git"], [])
 * // Returns "auto_approve"
 *
 * // Dangerous pattern - never auto-approved
 * getCommandDecision('echo "${var@P}"', ["echo"], [])
 * // Returns "ask_user"
 *
 * // Longest prefix match - denial wins
 * getCommandDecision("git push origin", ["git"], ["git push"])
 * // Returns "auto_deny"
 *
 * // Command chain - any denial blocks all
 * getCommandDecision("git status && rm file", ["git"], ["rm"])
 * // Returns "auto_deny"
 *
 * // No matches - ask user
 * getCommandDecision("unknown command", ["git"], ["rm"])
 * // Returns "ask_user"
 * ```
 *
 * @param command - The full command string to validate
 * @param allowedCommands - List of allowed command prefixes
 * @param deniedCommands - Optional list of denied command prefixes
 * @returns Decision indicating whether to approve, deny, or ask user
 */
export function getCommandDecision(
	command: string,
	allowedCommands: string[],
	deniedCommands?: string[],
): CommandDecision {
	return decideCommand(command, allowedCommands, deniedCommands, 0)
}

/**
 * How deep wrappers are followed (`sudo env nice sh -c '...'`). Deeper
 * nesting is not approved automatically.
 */
const MAX_WRAPPER_DEPTH = 8

function decideCommand(
	command: string,
	allowedCommands: string[],
	deniedCommands: string[] | undefined,
	depth: number,
): CommandDecision {
	if (!command?.trim()) {
		return "auto_approve"
	}

	// Split into the commands bash will run, including the ones nested in
	// substitutions, groups and heredoc bodies. The analysis also detects
	// shell syntax errors (unterminated quotes, unclosed heredocs).
	const { commands: subCommands, parseError, uncertainty } = analyzeCommand(command)

	// Reject commands with a shell syntax error. An unterminated quote means
	// the shell would report a parse error; in a compound command it may
	// partially execute the well-formed prefix before aborting. Returning a
	// distinct decision lets callers surface a useful message to the agent
	// rather than silently presenting the command for user approval.
	if (parseError !== null) {
		return "malformed_command"
	}

	const decisions: CommandDecision[] = subCommands.map((cmd) =>
		getAnalyzedCommandDecision(cmd, allowedCommands, deniedCommands, depth),
	)

	// If any sub-command is denied, deny the whole command
	if (decisions.includes("auto_deny")) {
		return "auto_deny"
	}

	// The split may differ from what bash runs, so nothing is proven allowed.
	if (uncertainty !== null) {
		return "ask_user"
	}

	// Require explicit user approval for dangerous patterns
	if (containsDangerousSubstitution(command)) {
		return "ask_user"
	}

	// If all sub-commands are approved, approve the whole command
	if (decisions.every((decision) => decision === "auto_approve")) {
		return "auto_approve"
	}

	// Otherwise, ask user
	return "ask_user"
}

/**
 * Decision for one analyzed sub-command. The deny list is matched against the
 * command as written, after quote removal (so `'r'm` or `FOO=1 rm` cannot
 * dodge a denied `rm`) and with the program's directory dropped (`/bin/rm`).
 * The allow list is matched only when the command word is a plain literal: a
 * quoted, escaped or expanded command word could be any program, so it is
 * never auto-approved.
 *
 * A command that runs another (`env rm`, `sh -c '...'`, `find -exec`, see
 * commandWrappers) is decided together with what it runs: a denied inner
 * command denies the whole, and the whole is approved only when the inner
 * commands are approved too. Inline code in another language is never
 * approved automatically while the deny list has entries.
 */
function getAnalyzedCommandDecision(
	cmd: AnalyzedCommand,
	allowedCommands: string[],
	deniedCommands: string[] | undefined,
	depth: number,
): CommandDecision {
	// Remove simple PowerShell-like redirections (e.g. 2>&1) before checking
	const text = cmd.text.replace(/\d*>&\d*/, "").trim()
	const matchText = cmd.matchText.replace(/\d*>&\d*/, "").trim()

	if (!text) return "auto_approve"

	const [commandWord, ...args] = cmd.words
	const programText =
		commandWord?.literal != null
			? [programName(commandWord.literal), ...args.map((word) => word.literal ?? word.raw)].join(" ")
			: matchText

	const longestAllowedMatch = cmd.commandIsLiteral ? findLongestPrefixMatch(text, allowedCommands || []) : null
	const longestDeniedMatch = longestMatchOf([text, matchText, programText], deniedCommands)

	if (longestDeniedMatch && (!longestAllowedMatch || longestDeniedMatch.length >= longestAllowedMatch.length)) {
		return "auto_deny"
	}
	const own: CommandDecision = longestAllowedMatch ? "auto_approve" : "ask_user"

	const unwrapped = unwrapCommand(cmd.words)
	// Code in another language (`python3 -c`, `awk 'BEGIN{system(...)}'`) may run any program, a denied one too.
	const codeMayRunDenied = unwrapped.code.length > 0 && Boolean(deniedCommands?.length)
	if (unwrapped.commands.length === 0 && !unwrapped.opaque && unwrapped.tails.length === 0 && !codeMayRunDenied) {
		return own
	}
	if (depth >= MAX_WRAPPER_DEPTH) {
		return longestMatchOf(unwrapped.commands, deniedCommands) ? "auto_deny" : "ask_user"
	}
	const inner = unwrapped.commands.map((command) => {
		const decision = decideCommand(command, allowedCommands, deniedCommands, depth + 1)
		// A payload the shell cannot parse is not approved, but only a real denial denies.
		return decision === "malformed_command" ? "ask_user" : decision
	})
	if (inner.includes("auto_deny")) {
		return "auto_deny"
	}
	if (unwrapped.opaque || codeMayRunDenied || longestMatchOf(unwrapped.tails, deniedCommands)) {
		return "ask_user"
	}
	return own === "auto_approve" && inner.every((decision) => decision === "auto_approve")
		? "auto_approve"
		: "ask_user"
}

/** The longest list entry that prefixes any of `forms`. */
function longestMatchOf(forms: string[], prefixes: string[] | undefined): string | null {
	const matches = forms
		.map((form) => findLongestPrefixMatch(form, prefixes || []))
		.filter((match): match is string => match !== null)
	return matches.sort((a, b) => b.length - a.length)[0] ?? null
}
