import { useEffect, useState, useMemo } from "react"
import { t } from "i18next"
import { ChevronDown, OctagonX } from "lucide-react"

import { type ExtensionMessage, type CommandExecutionStatus, commandExecutionStatusSchema } from "@tumble-code/types"

import { parseCommand, safeJsonParse, COMMAND_OUTPUT_STRING } from "@tumble-code/core/browser"

import { vscode } from "@src/utils/vscode"
import { extractPatternsFromCommand } from "@src/utils/command-parser"
import { useExtensionSelector } from "@src/context/ExtensionStateContext"
import { cn } from "@src/lib/utils"

import { Button, StandardTooltip } from "@src/components/ui"
import CodeBlock from "@src/components/common/CodeBlock"

import { CommandPatternSelector } from "./CommandPatternSelector"
import { useReadOnlyRows } from "./rows/ReadOnlyRowsContext"
import { TerminalOutput } from "./TerminalOutput"
import { onExtensionMessage } from "@src/utils/extensionBus"

// Module-level cache of the most recent status for each executionId. Populated
// by the shared router so that a CommandExecution component that mounts after
// the "started" event was already delivered can recover the status from the
// cache rather than staying stuck at null. Bounded by size and reset on task switch.
const STATUS_CACHE_MAX_ENTRIES = 200
const statusCache = new Map<string, CommandExecutionStatus>()
let lastStatusCacheTaskTs: number | undefined

const setStatusCacheEntry = (executionId: string, data: CommandExecutionStatus) => {
	statusCache.delete(executionId)
	if (statusCache.size >= STATUS_CACHE_MAX_ENTRIES) {
		const oldest = statusCache.keys().next().value
		if (oldest !== undefined) {
			statusCache.delete(oldest)
		}
	}
	statusCache.set(executionId, data)
}

type StatusListener = (data: CommandExecutionStatus) => void

// Shared router: parses and Zod-validates each commandExecutionStatus message
// exactly once, then dispatches only to the listeners matching its executionId
// so non-matching rows perform zero parsing work.
const statusListeners = new Map<string, Set<StatusListener>>()
let unsubscribeStatusBus: (() => void) | null = null

const dispatchCommandExecutionStatus = (message: ExtensionMessage) => {
	if (message.type !== "commandExecutionStatus") {
		return
	}
	const result = commandExecutionStatusSchema.safeParse(safeJsonParse(message.text, {}))
	if (!result.success) {
		return
	}
	const data = result.data
	const { executionId } = data

	if (data.status === "started") {
		setStatusCacheEntry(executionId, data)
	} else if (data.status === "exited" || data.status === "error" || data.status === "timeout") {
		statusCache.delete(executionId)
	}

	const listeners = statusListeners.get(executionId)
	if (!listeners) {
		return
	}
	for (const listener of listeners) {
		listener(data)
	}
}

const subscribeCommandExecutionStatus = (executionId: string, listener: StatusListener): (() => void) => {
	let listeners = statusListeners.get(executionId)
	if (!listeners) {
		listeners = new Set()
		statusListeners.set(executionId, listeners)
	}
	listeners.add(listener)

	if (!unsubscribeStatusBus) {
		unsubscribeStatusBus = onExtensionMessage("commandExecutionStatus", dispatchCommandExecutionStatus)
	}

	return () => {
		const current = statusListeners.get(executionId)
		if (current) {
			current.delete(listener)
			if (current.size === 0) {
				statusListeners.delete(executionId)
			}
		}
		if (statusListeners.size === 0 && unsubscribeStatusBus) {
			unsubscribeStatusBus()
			unsubscribeStatusBus = null
		}
	}
}

interface CommandPattern {
	pattern: string
	description?: string
}

interface CommandExecutionProps {
	executionId: string
	text?: string
	icon?: React.JSX.Element | null
	title?: React.JSX.Element | null
	// Expansion is owned by the chat row (ChatView's expandedRows map keyed by
	// message ts), exactly like the other collapsible rows, so the choice
	// survives virtualized unmount/remount and defaults to collapsed. The
	// chevron hides the whole body: the command, its output and the pattern
	// selector. A command can itself be dozens of lines (a script passed
	// through a heredoc), so leaving it mounted kept the row half a screen
	// tall even with the output collapsed.
	isExpanded?: boolean
	onToggleExpand?: () => void
}

export const CommandExecution = ({
	executionId,
	text,
	icon,
	title,
	isExpanded = false,
	onToggleExpand,
}: CommandExecutionProps) => {
	// P1: narrow slices.
	const taskTs = useExtensionSelector((s) => s.clineMessages?.[0]?.ts)
	useEffect(() => {
		if (taskTs !== undefined && lastStatusCacheTaskTs !== undefined && taskTs !== lastStatusCacheTaskTs) {
			statusCache.clear()
		}
		if (taskTs !== undefined) {
			lastStatusCacheTaskTs = taskTs
		}
	}, [taskTs])
	const allowedCommands = useExtensionSelector((s) => s.allowedCommands)
	const deniedCommands = useExtensionSelector((s) => s.deniedCommands)
	const setAllowedCommands = useExtensionSelector((s) => s.setAllowedCommands)
	const setDeniedCommands = useExtensionSelector((s) => s.setDeniedCommands)

	const { command, output: parsedOutput } = useMemo(() => parseCommandAndOutput(text), [text])

	const [streamingOutput, setStreamingOutput] = useState("")
	// Initialize from the module-level cache so that components mounting after
	// the "started" event was delivered still show the running indicator.
	const [status, setStatus] = useState<CommandExecutionStatus | null>(() =>
		taskTs === undefined || lastStatusCacheTaskTs === undefined || taskTs === lastStatusCacheTaskTs
			? (statusCache.get(executionId) ?? null)
			: null,
	)
	// Abort reaches the open task's terminal, not a subagent's (see ReadOnlyRowsContext).
	const readOnly = useReadOnlyRows()

	// The command's output can either come from the text associated with the
	// task message (this is the case for completed commands) or from the
	// streaming output (this is the case for running commands).
	const output = streamingOutput || parsedOutput

	// A collapsed row hides the command itself, so the header carries a one-line
	// preview to say what is folded away. Blank lines are skipped (a script
	// passed through a heredoc often starts with one) and the ellipsis marks
	// that further lines follow.
	const commandPreview = useMemo(() => {
		const lines = command
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0)

		if (lines.length === 0) {
			return ""
		}

		return lines.length > 1 ? `${lines[0]}…` : lines[0]
	}, [command])

	// Extract command patterns from the actual command that was executed
	const commandPatterns = useMemo<CommandPattern[]>(() => {
		// First get all individual commands (including subshell commands) using parseCommand
		const { commands: allCommands } = parseCommand(command)

		// Then extract patterns from each command using the existing pattern extraction logic
		const allPatterns = new Set<string>()

		// Add all individual commands first. Multi-line patterns (e.g. heredocs,
		// unterminated quotes) are opaque tokens and must not be added verbatim --
		// their body lines would surface as approvable patterns. Only add
		// single-line commands; multi-line tokens are covered by pattern extraction.
		allCommands.forEach((cmd) => {
			if (cmd.trim() && !cmd.includes("\n")) {
				allPatterns.add(cmd.trim())
			}
		})

		// Then add extracted patterns for each command
		allCommands.forEach((cmd) => {
			const patterns = extractPatternsFromCommand(cmd)
			patterns.forEach((pattern) => allPatterns.add(pattern))
		})

		return Array.from(allPatterns).map((pattern) => ({
			pattern,
		}))
	}, [command])

	// Handle pattern changes
	const handleAllowPatternChange = (pattern: string) => {
		const isAllowed = allowedCommands.includes(pattern)
		const newAllowed = isAllowed ? allowedCommands.filter((p) => p !== pattern) : [...allowedCommands, pattern]
		const newDenied = deniedCommands.filter((p) => p !== pattern)

		setAllowedCommands(newAllowed)
		setDeniedCommands(newDenied)

		vscode.postMessage({
			type: "updateSettings",
			updatedSettings: { allowedCommands: newAllowed, deniedCommands: newDenied },
		})
	}

	const handleDenyPatternChange = (pattern: string) => {
		const isDenied = deniedCommands.includes(pattern)
		const newDenied = isDenied ? deniedCommands.filter((p) => p !== pattern) : [...deniedCommands, pattern]
		const newAllowed = allowedCommands.filter((p) => p !== pattern)

		setAllowedCommands(newAllowed)
		setDeniedCommands(newDenied)

		vscode.postMessage({
			type: "updateSettings",
			updatedSettings: { allowedCommands: newAllowed, deniedCommands: newDenied },
		})
	}

	useEffect(() => {
		return subscribeCommandExecutionStatus(executionId, (data) => {
			switch (data.status) {
				case "started":
				case "exited":
				case "error":
				case "timeout":
					setStatus(data)
					break
				case "fallback":
					// Not a terminal state -- signals a mid-execution retry
					// via execa after a shell integration failure. A new
					// "started" event will follow, so leave the cache intact.
					// The output stays collapsed; the user opens it with the
					// chevron like any other row.
					break
				case "output":
					setStreamingOutput(data.output)
					break
				default:
					setStatus(data)
					break
			}
		})
	}, [executionId])

	// The 2px status edge of the framed block, the same colours as ToolBlock.
	const statusEdgeColor =
		status?.status === "started"
			? "var(--status-running)"
			: status?.status === "error" || (status?.status === "exited" && status.exitCode !== 0)
				? "var(--status-failed)"
				: status?.status === "exited"
					? "var(--status-done)"
					: "var(--frame)"

	return (
		<>
			<div className="flex flex-row items-center justify-between gap-2 mb-1">
				<div className="flex flex-row items-center gap-2 min-w-0 flex-1">
					{icon}
					{title}
					{/* Status dots are one size (8px) and always paired with a word or the
					    exit code, so the status is never colour alone. */}
					{status?.status === "started" && (
						<StandardTooltip content={t("chat:commandExecution.running")}>
							<div className="flex flex-row items-center gap-1.5 text-xs text-vscode-descriptionForeground shrink-0">
								<div className="size-2 shrink-0 bg-[var(--status-running)] animate-pulse-soft" />
								<span>{t("chat:commandExecution.running")}</span>
							</div>
						</StandardTooltip>
					)}
					{status?.status === "exited" && (
						<StandardTooltip content={t("chat:commandExecution.exitStatus", { exitCode: status.exitCode })}>
							<div className="flex flex-row items-center gap-1.5 font-mono text-xs text-vscode-descriptionForeground shrink-0">
								<div
									className={cn(
										"size-2 shrink-0",
										status.exitCode === 0 ? "bg-[var(--status-done)]" : "bg-[var(--status-failed)]",
									)}
								/>
								<span>{status.exitCode}</span>
							</div>
						</StandardTooltip>
					)}
					{status?.status === "error" && (
						<StandardTooltip content={status.message ?? t("chat:commandExecution.malformedCommand")}>
							<div className="flex flex-row items-center gap-1.5 text-xs text-vscode-errorForeground shrink-0">
								<div className="size-2 shrink-0 bg-[var(--status-failed)]" />
								<span>{t("chat:error")}</span>
							</div>
						</StandardTooltip>
					)}
					{!isExpanded && commandPreview && (
						<div className="font-mono text-xs text-vscode-descriptionForeground truncate min-w-0">
							{commandPreview}
						</div>
					)}
				</div>
				<div className=" flex flex-row items-center justify-between gap-2 px-1">
					<div className="flex flex-row items-center gap-1">
						{status?.status === "started" && !readOnly && (
							<div className="flex flex-row items-center gap-2 font-mono text-xs">
								{status.pid && <div className="whitespace-nowrap">(PID: {status.pid})</div>}
								<StandardTooltip content={t("chat:commandExecution.abort")}>
									<Button
										aria-label={t("chat:commandExecution.abort")}
										variant="ghost"
										size="icon"
										onClick={() =>
											vscode.postMessage({
												type: "terminalOperation",
												terminalOperation: "abort",
											})
										}>
										<OctagonX className="size-4" />
									</Button>
								</StandardTooltip>
							</div>
						)}
						{/* Always shown: a row always has a command to fold away, even
						    before any output has arrived. */}
						<Button
							variant="ghost"
							size="icon"
							aria-label={t(
								isExpanded
									? "chat:commandExecution.collapseCommand"
									: "chat:commandExecution.expandCommand",
							)}
							aria-expanded={isExpanded}
							onClick={onToggleExpand}>
							<ChevronDown
								className={cn("size-4 transition-transform duration-300", isExpanded && "rotate-180")}
							/>
						</Button>
					</div>
				</div>
			</div>

			{/* Nothing below the header is mounted while collapsed: no code block,
			    no ANSI conversion of the output, no pattern selector. */}
			{isExpanded && (
				<div
					className="ml-6 mt-2 overflow-hidden border border-frame bg-surface rounded-control"
					style={{ borderLeft: `var(--border-status) solid ${statusEdgeColor}` }}>
					<div className="p-2">
						<CodeBlock source={command} language="shell" />
						{output.length > 0 && (
							<div className="mt-2 -mx-2 -mb-2 border-t border-frame">
								<TerminalOutput content={output} />
							</div>
						)}
					</div>
					{command && command.trim() && (
						<CommandPatternSelector
							patterns={commandPatterns}
							allowedCommands={allowedCommands}
							deniedCommands={deniedCommands}
							onAllowPatternChange={handleAllowPatternChange}
							onDenyPatternChange={handleDenyPatternChange}
						/>
					)}
				</div>
			)}
		</>
	)
}

CommandExecution.displayName = "CommandExecution"

const parseCommandAndOutput = (text: string | undefined) => {
	if (!text) {
		return { command: "", output: "" }
	}

	const index = text.indexOf(COMMAND_OUTPUT_STRING)

	if (index === -1) {
		return { command: text, output: "" }
	}

	return {
		command: text.slice(0, index),
		output: text.slice(index + COMMAND_OUTPUT_STRING.length),
	}
}
