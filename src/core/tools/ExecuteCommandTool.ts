import fs from "fs/promises"
import * as path from "path"
import * as vscode from "vscode"

import delay from "delay"

import {
	CommandExecutionStatus,
	DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE,
	PersistedCommandOutput,
	isCompactProfile,
	readCliRuntimeEnv,
	SETTINGS_DEFAULTS,
	TelemetryEventName,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import type { Task } from "../task/Task"
import { ignorePartialAskRejection } from "../task/AskIgnoredError"

import { ToolUse, ToolResponse } from "../../shared/tools"
import { formatResponse } from "../prompts/responses"
import { parseCommand } from "@tumble-code/core/browser"
import {
	ExitCodeDetails,
	RooTerminalCallbacks,
	RooTerminalProvider,
	RooTerminalProcess,
	RooTerminalProcessResultPromise,
	ShellIntegrationError,
	ShellIntegrationErrorDetails,
} from "../../integrations/terminal/types"
import { TerminalRegistry } from "../../integrations/terminal/TerminalRegistry"
import { Terminal } from "../../integrations/terminal/Terminal"
import { TERMINAL_OUTPUT_THROTTLE_MS } from "../../integrations/terminal/BaseTerminalProcess"
import { OutputInterceptor } from "../../integrations/terminal/OutputInterceptor"
import { Package } from "../../shared/package"
import { t } from "../../i18n"
import { getTaskDirectoryPath } from "../../utils/storage"
import { isPathOutsideWorkspace, realPathOf } from "../../utils/pathUtils"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import { logger } from "../../utils/logging"

export { ShellIntegrationError } from "../../integrations/terminal/types"

export function canRetryShellIntegrationError(error: unknown): error is ShellIntegrationError {
	return error instanceof ShellIntegrationError && !error.commandSubmitted
}

export function getTerminalProviderForExecution(terminalShellIntegrationDisabled: boolean): {
	terminalProvider: RooTerminalProvider
	isCmdExeFallback: boolean
} {
	const isCmdExeFallback = !terminalShellIntegrationDisabled && Terminal.isActiveShellCmdExe()
	const terminalProvider = terminalShellIntegrationDisabled || isCmdExeFallback ? "execa" : "vscode"

	return { terminalProvider, isCmdExeFallback }
}

interface ExecuteCommandParams {
	command: string
	cwd?: string
	timeout?: number | null
}

export function resolveAgentTimeoutMs(timeoutSeconds: number | null | undefined): number {
	const requestedAgentTimeout = typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? timeoutSeconds * 1000 : 0

	// In CLI runtime, stdin harnesses expect command lifetime to be governed
	// solely by commandExecutionTimeout (user setting), not model-provided
	// background timeouts.
	return readCliRuntimeEnv(process.env).isCliRuntime ? 0 : requestedAgentTimeout
}

export class ExecuteCommandTool extends BaseTool<"execute_command"> {
	readonly name = "execute_command" as const

	async execute(params: ExecuteCommandParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { command, cwd: customCwd, timeout: timeoutSeconds } = params
		const { handleError, pushToolResult, askApproval } = callbacks

		try {
			if (!command) {
				this.recordFailure(task, "execute_command")
				pushToolResult(await task.sayAndCreateMissingParamError("execute_command", "command"))
				return
			}

			// The model may pick where the command runs. The user sees only the
			// command, so a directory outside the workspace is refused: a command
			// that must run elsewhere says so itself (`cd /elsewhere && ...`),
			// where the user sees it and the command checks look at it.
			const workingDir = resolveCommandWorkingDir(task.cwd, customCwd)

			if (customCwd && !isCommandWorkingDirInWorkspace(task.cwd, workingDir)) {
				task.didToolFailInCurrentTurn = true
				pushToolResult(
					formatResponse.toolError(
						`The working directory '${workingDir}' is outside the workspace. Leave out "cwd" to run the command in the workspace, or start the command with "cd <directory> &&" so the user sees where it runs.`,
					),
				)
				return
			}

			const ignoredFileAttemptedToAccess = task.rooIgnoreController?.validateCommand(command, workingDir)

			if (ignoredFileAttemptedToAccess) {
				await task.say("rooignore_error", ignoredFileAttemptedToAccess)
				pushToolResult(formatResponse.rooIgnoreError(ignoredFileAttemptedToAccess))
				return
			}

			task.consecutiveMistakeCount = 0

			// Detect shell syntax errors (unterminated quotes, unclosed heredocs) before
			// presenting the command for approval. Surfacing this as a tool error gives
			// the agent a precise, actionable message so it can retry with a corrected
			// command, rather than receiving a generic denial from the approval dialog.
			const { parseError } = parseCommand(command)
			if (parseError !== null) {
				const executionId = task.lastMessageTs?.toString() ?? Date.now().toString()
				const provider = await task.providerRef.deref()
				const errorStatus: CommandExecutionStatus = {
					executionId,
					status: "error",
					message: parseError.message,
				}
				provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(errorStatus) })
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError(parseError.message))
				return
			}

			// A command that may write a protected file, or read a .rooignore'd one
			// its text does not name, is not approved automatically.
			const needsConsent =
				(task.rooProtectedController?.isCommandWriteProtected(command, workingDir) ?? false) ||
				(task.rooIgnoreController?.commandMayReadIgnored(command, workingDir) ?? false)
			const didApprove = await askApproval("command", command, undefined, needsConsent)

			if (!didApprove) {
				return
			}

			const executionId = task.lastMessageTs?.toString() ?? Date.now().toString()
			const provider = await task.providerRef.deref()
			const providerState = await provider?.getState()

			const { terminalShellIntegrationDisabled = SETTINGS_DEFAULTS.terminalShellIntegrationDisabled } =
				providerState ?? {}

			// Get command execution timeout from VSCode configuration (in seconds)
			const commandExecutionTimeoutSeconds = vscode.workspace
				.getConfiguration(Package.name)
				.get<number>("commandExecutionTimeout", 0)

			// Get command timeout allowlist from VSCode configuration
			const commandTimeoutAllowlist = vscode.workspace
				.getConfiguration(Package.name)
				.get<string[]>("commandTimeoutAllowlist", [])

			// Check if command matches any prefix in the allowlist
			const isCommandAllowlisted = commandTimeoutAllowlist.some((prefix) => command.startsWith(prefix.trim()))

			// Convert seconds to milliseconds for internal use, but skip timeout if command is allowlisted
			const commandExecutionTimeout = isCommandAllowlisted ? 0 : commandExecutionTimeoutSeconds * 1000

			// Convert agent-specified timeout from seconds to milliseconds
			const agentTimeout = resolveAgentTimeoutMs(timeoutSeconds)

			const options: ExecuteCommandOptions = {
				executionId,
				command,
				customCwd,
				terminalShellIntegrationDisabled,
				commandExecutionTimeout,
				agentTimeout,
			}

			try {
				const [rejected, result] = await executeCommandInTerminal(task, options)

				if (rejected) {
					task.didRejectTool = true
				}

				pushToolResult(result)
			} catch (error: unknown) {
				// Invalidate pending ask from first execution to prevent race condition
				task.supersedePendingAsk()

				if (canRetryShellIntegrationError(error)) {
					// Silent retry via execa — shell startup race, command was not submitted.
					const status: CommandExecutionStatus = { executionId, status: "fallback" }
					provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(status) })

					const [rejected, result] = await executeCommandInTerminal(task, {
						...options,
						terminalShellIntegrationDisabled: true,
					})

					if (rejected) {
						task.didRejectTool = true
					}

					pushToolResult(result)
				} else if (error instanceof ShellIntegrationError) {
					// Command was submitted but shell integration lost track of it — show warning.
					await task.say("shell_integration_warning")
					pushToolResult(
						"Command was submitted in the VS Code terminal, but shell integration did not report its output or completion status. Do not run the command again automatically.",
					)
				} else {
					throw error
				}
			}

			return
		} catch (error) {
			await handleError("executing command", error as Error, this.name)
			return
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"execute_command">): Promise<void> {
		const command = block.params.command
		await task.ask("command", command ?? "", block.partial).catch(ignorePartialAskRejection)
	}
}

/** Where a command runs: the task's directory, or the `cwd` the model gave, relative to it. */
export function resolveCommandWorkingDir(taskCwd: string, customCwd: string | undefined): string {
	return customCwd ? path.resolve(taskCwd, customCwd) : taskCwd
}

/** True when `workingDir` lies in the task's directory or in a workspace folder, by its real path too. */
export function isCommandWorkingDirInWorkspace(taskCwd: string, workingDir: string): boolean {
	const inTaskCwd = (candidate: string) => {
		const relative = path.relative(realPathOf(path.resolve(taskCwd)), candidate)
		return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
	}
	const real = realPathOf(path.resolve(workingDir))
	return inTaskCwd(real) || !isPathOutsideWorkspace(workingDir)
}

export type ExecuteCommandOptions = {
	executionId: string
	command: string
	customCwd?: string
	terminalShellIntegrationDisabled?: boolean
	commandExecutionTimeout?: number
	agentTimeout?: number
}

export async function executeCommandInTerminal(
	task: Task,
	{
		executionId,
		command,
		customCwd,
		terminalShellIntegrationDisabled = SETTINGS_DEFAULTS.terminalShellIntegrationDisabled,
		commandExecutionTimeout = 0,
		agentTimeout = 0,
	}: ExecuteCommandOptions,
): Promise<[boolean, ToolResponse]> {
	// Convert milliseconds back to seconds for display purposes.
	const commandExecutionTimeoutSeconds = commandExecutionTimeout / 1000
	let workingDir = resolveCommandWorkingDir(task.cwd, customCwd)

	try {
		await fs.access(workingDir)
	} catch (error) {
		return [false, `Working directory '${workingDir}' does not exist.`]
	}

	let message: { text?: string; images?: string[] } | undefined
	let runInBackground = false
	const userTimeoutRef: { id?: NodeJS.Timeout } = {}
	let result: string = ""
	let persistedResult: PersistedCommandOutput | undefined
	let exitDetails: ExitCodeDetails | undefined
	let shellIntegrationError: ShellIntegrationError | undefined
	let hasAskedForCommandOutput = false

	const { terminalProvider, isCmdExeFallback } = getTerminalProviderForExecution(terminalShellIntegrationDisabled)
	const provider = await task.providerRef.deref()

	// cmd.exe can't use shell integration — tell the webview to expand the output
	// panel immediately (same effect as the retry-fallback path).
	if (isCmdExeFallback) {
		const status: CommandExecutionStatus = { executionId, status: "fallback" }
		provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(status) })
	}

	const interceptor = await createCommandOutputInterceptor({
		task,
		provider,
		executionId,
		command,
	})

	const outputStreamer = createCommandOutputStreamer({
		task,
		provider,
		executionId,
		interceptor,
	})

	// Track when onCompleted callback finishes to avoid race condition.
	// The callback is async but Terminal/ExecaTerminal don't await it, so we track completion
	// explicitly to ensure persistedResult is set before we use it.
	let resolveOnCompleted: (() => void) | undefined
	const onCompletedPromise = new Promise<void>((resolve) => {
		resolveOnCompleted = resolve
	})

	const callbacks: RooTerminalCallbacks = {
		onLine: async (lines: string, process: RooTerminalProcess) => {
			outputStreamer.append(lines)

			if (runInBackground || hasAskedForCommandOutput) {
				return
			}

			// Mark that we've asked to prevent multiple concurrent asks
			hasAskedForCommandOutput = true

			try {
				const { response, text, images } = await task.ask("command_output", "")
				runInBackground = true

				if (response === "messageResponse") {
					message = { text, images }
					process.continue()
				}
			} catch (_error) {
				// Silently handle ask errors (e.g., "Current ask promise was ignored")
			}
		},
		onCompleted: async (output: string | undefined) => {
			try {
				// The command is finished for good, so the user timeout no longer protects anything.
				clearTimeout(userTimeoutRef.id)
				const finalized = await outputStreamer.finalize(output)
				persistedResult = finalized.persistedResult
				result = finalized.result
			} finally {
				// Signal that onCompleted has finished, so the main code can safely use persistedResult
				resolveOnCompleted?.()
			}
		},
		onShellExecutionStarted: (pid: number | undefined) => {
			const status: CommandExecutionStatus = { executionId, status: "started", pid, command }
			provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(status) })
		},
		onShellExecutionComplete: (details: ExitCodeDetails) => {
			outputStreamer.flushPendingStatusOutput()
			const status: CommandExecutionStatus = { executionId, status: "exited", exitCode: details.exitCode }
			provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(status) })
			exitDetails = details
		},
	}

	if (terminalProvider === "vscode") {
		callbacks.onNoShellIntegration = async (details: ShellIntegrationErrorDetails) => {
			TelemetryService.instance.capture(TelemetryEventName.SHELL_INTEGRATION_ERROR, { taskId: task.taskId })
			shellIntegrationError = new ShellIntegrationError(details.message, details.commandSubmitted)
		}
	}

	const terminal = await TerminalRegistry.getOrCreateTerminal(workingDir, task.taskId, terminalProvider)

	if (terminal instanceof Terminal) {
		terminal.terminal.show(true)

		// Update the working directory in case the terminal we asked for has
		// a different working directory so that the model will know where the
		// command actually executed.
		workingDir = terminal.getCurrentWorkingDirectory()
	}

	const process = terminal.runCommand(command, callbacks)
	task.terminalProcess = process

	try {
		const { timedOut } = await raceCommandWithTimeouts({
			process,
			task,
			agentTimeout,
			commandExecutionTimeout,
			onBackground: () => {
				runInBackground = true
			},
			isBackgrounded: () => runInBackground,
			userTimeoutRef,
		})

		if (timedOut) {
			outputStreamer.flushPendingStatusOutput()
			const status: CommandExecutionStatus = { executionId, status: "timeout" }
			provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(status) })
			await task.say("error", t("common:errors:command_timeout", { seconds: commandExecutionTimeoutSeconds }))
			task.didToolFailInCurrentTurn = true
			task.terminalProcess = undefined

			return [
				false,
				`The command was terminated after exceeding a user-configured ${commandExecutionTimeoutSeconds}s timeout. Do not try to re-run the command.`,
			]
		}
	} catch (error) {
		outputStreamer.flushPendingStatusOutput()
		throw error
	} finally {
		outputStreamer.clearPendingTimer()
		task.terminalProcess = undefined
	}

	if (shellIntegrationError) {
		throw shellIntegrationError
	}

	// Wait for a short delay to ensure all messages are sent to the webview.
	// This delay allows time for non-awaited promises to be created and
	// for their associated messages to be sent to the webview, maintaining
	// the correct order of messages (although the webview is smart about
	// grouping command_output messages despite any gaps anyways).
	await delay(50)

	// Wait for onCompleted callback to finish if shell execution completed.
	// This ensures persistedResult is set before we try to use it, fixing the race
	// condition where exitDetails is set (sync) before the async onCompleted finishes.
	if (exitDetails && onCompletedPromise) {
		await onCompletedPromise
	}

	if (message) {
		await task.say("user_feedback", message.text, message.images)
	}

	return formatTerminalExecutionResult({
		message,
		completed: outputStreamer.isCompleted(),
		exitDetails,
		persistedResult,
		result,
		workingDir,
		getCurrentWorkingDir: () => terminal.getCurrentWorkingDirectory().toPosix(),
	})
}

type TaskProvider = Awaited<ReturnType<Task["providerRef"]["deref"]>>

// Bound accumulated output buffer size to prevent unbounded memory growth for long-running commands.
// The interceptor preserves full output; this buffer is only for UI display (100KB limit).
const MAX_ACCUMULATED_OUTPUT_SIZE = 100_000

/**
 * Create an OutputInterceptor if we have storage available. Not under the compact profile: its
 * result cites an artifact for read_artifact, which compact does not offer. The output then
 * stays inline and Task#pushToolResultToUserContent cuts it to the compact cap.
 */
async function createCommandOutputInterceptor({
	task,
	provider,
	executionId,
	command,
}: {
	task: Task
	provider: TaskProvider
	executionId: string
	command: string
}): Promise<OutputInterceptor | undefined> {
	const globalStoragePath = provider?.context?.globalStorageUri?.fsPath

	if (!globalStoragePath || isCompactProfile(task.apiConfiguration)) {
		return undefined
	}

	const taskDir = await getTaskDirectoryPath(globalStoragePath, task.taskId)
	const storageDir = path.join(taskDir, "command-output")
	const providerState = await provider?.getState()
	const terminalOutputPreviewSize = providerState?.terminalOutputPreviewSize ?? DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE

	return new OutputInterceptor({
		executionId,
		taskId: task.taskId,
		command,
		storageDir,
		previewSize: terminalOutputPreviewSize,
	})
}

/**
 * Buffer, compress, persist, and throttle-stream terminal command output to the UI.
 */
function createCommandOutputStreamer({
	task,
	provider,
	executionId,
	interceptor,
}: {
	task: Task
	provider: TaskProvider
	executionId: string
	interceptor: OutputInterceptor | undefined
}) {
	let accumulatedOutput = ""
	let latestCompressedOutput = ""
	let outputDirty = false
	let lastStatusOutputEmitted = ""
	let lastQueuedCommandOutput = ""
	let lastCommandOutputEmitAt = 0
	let pendingCommandOutputEmitTimer: NodeJS.Timeout | undefined
	let commandOutputSayChain: Promise<void> = Promise.resolve()
	let completed = false

	const emitStatusOutput = (output: string, force = false) => {
		if (!force && output === lastStatusOutputEmitted) {
			return
		}
		lastStatusOutputEmitted = output
		const status: CommandExecutionStatus = { executionId, status: "output", output }
		provider?.postMessageToWebview({ type: "commandExecutionStatus", text: JSON.stringify(status) })
	}

	const queueCommandOutputMessage = (text: string, partial: boolean, force = false): Promise<void> => {
		if (!force && text === lastQueuedCommandOutput) {
			return commandOutputSayChain
		}

		lastQueuedCommandOutput = text
		commandOutputSayChain = commandOutputSayChain
			.then(async () => {
				await task.say("command_output", text, undefined, partial, undefined, undefined, {
					isNonInteractive: true,
				})
			})
			.catch((error) => {
				logger.error("[ExecuteCommandTool] Failed to publish command output:", error)
			})

		return commandOutputSayChain
	}

	const emitThrottledOutput = () => {
		pendingCommandOutputEmitTimer = undefined
		if (!outputDirty || completed) {
			return
		}
		outputDirty = false
		lastCommandOutputEmitAt = Date.now()
		const compressedOutput = Terminal.compressTerminalOutput(accumulatedOutput)
		latestCompressedOutput = compressedOutput
		if (!compressedOutput) {
			return
		}
		emitStatusOutput(compressedOutput)
		void queueCommandOutputMessage(compressedOutput, true)
	}

	const schedulePartialCommandOutputUpdate = () => {
		if (!outputDirty || completed) {
			return
		}

		const elapsed = Date.now() - lastCommandOutputEmitAt
		if (elapsed >= TERMINAL_OUTPUT_THROTTLE_MS) {
			emitThrottledOutput()
			return
		}

		if (!pendingCommandOutputEmitTimer) {
			pendingCommandOutputEmitTimer = setTimeout(emitThrottledOutput, TERMINAL_OUTPUT_THROTTLE_MS - elapsed)
		}
	}

	const flushPendingStatusOutput = () => {
		if (completed) {
			return
		}
		if (outputDirty) {
			outputDirty = false
			latestCompressedOutput = Terminal.compressTerminalOutput(accumulatedOutput)
		}
		if (latestCompressedOutput) {
			emitStatusOutput(latestCompressedOutput)
		}
	}

	const clearPendingTimer = () => {
		clearTimeout(pendingCommandOutputEmitTimer)
		pendingCommandOutputEmitTimer = undefined
	}

	return {
		append(lines: string) {
			accumulatedOutput += lines

			// Trim accumulated output to prevent unbounded memory growth
			if (accumulatedOutput.length > MAX_ACCUMULATED_OUTPUT_SIZE) {
				accumulatedOutput = accumulatedOutput.slice(-MAX_ACCUMULATED_OUTPUT_SIZE)
			}

			// Write to interceptor for persisted output
			interceptor?.write(lines)

			outputDirty = true
			schedulePartialCommandOutputUpdate()
		},
		async finalize(output: string | undefined): Promise<{
			result: string
			persistedResult: PersistedCommandOutput | undefined
		}> {
			clearPendingTimer()

			// Finalize interceptor and get persisted result.
			// We await finalize() to ensure the artifact file is fully flushed
			// before we advertise the artifact_id to the LLM.
			const persistedResult = interceptor ? await interceptor.finalize() : undefined

			// Continue using compressed output for UI display
			const result = Terminal.compressTerminalOutput(output ?? "")
			outputDirty = false
			latestCompressedOutput = result
			if (result) {
				emitStatusOutput(result, true)
			}

			// Preserve order: wait for queued partial updates, then emit the final
			// non-partial command_output update.
			await commandOutputSayChain
			await queueCommandOutputMessage(result, false, true)
			completed = true

			return { result, persistedResult }
		},
		flushPendingStatusOutput,
		clearPendingTimer,
		isCompleted: () => completed,
	}
}

/**
 * Dual-timeout race:
 * - Agent timeout: transitions the command to background (continues running)
 * - User timeout: aborts the command (kills it)
 * Both timers run independently: the user timeout remains active as a safety net
 * even after the agent timeout moves the command to the background, and is only
 * cleared when the command itself completes (onCompleted) or never backgrounds.
 */
async function raceCommandWithTimeouts({
	process,
	task,
	agentTimeout,
	commandExecutionTimeout,
	onBackground,
	isBackgrounded,
	userTimeoutRef,
}: {
	process: RooTerminalProcessResultPromise
	task: Task
	agentTimeout: number
	commandExecutionTimeout: number
	onBackground: () => void
	isBackgrounded: () => boolean
	userTimeoutRef: { id?: NodeJS.Timeout }
}): Promise<{ timedOut: boolean }> {
	let agentTimeoutId: NodeJS.Timeout | undefined
	let isUserTimedOut = false

	try {
		const racers: Promise<void>[] = [process]

		// Agent timeout: transition to background (command keeps running)
		if (agentTimeout > 0) {
			racers.push(
				new Promise<void>((resolve) => {
					agentTimeoutId = setTimeout(() => {
						onBackground()
						process.continue()
						task.supersedePendingAsk()
						resolve()
					}, agentTimeout)
				}),
			)
		}

		// User timeout: abort the command (existing behavior).
		// Capture `process` directly so the timer still targets this command after
		// it transitions to the background (when task.terminalProcess is cleared).
		if (commandExecutionTimeout > 0) {
			racers.push(
				new Promise<void>((_, reject) => {
					userTimeoutRef.id = setTimeout(() => {
						isUserTimedOut = true
						process.abort()
						reject(new Error(`Command execution timed out after ${commandExecutionTimeout}ms`))
					}, commandExecutionTimeout)
				}),
			)
		}

		await Promise.race(racers)
		return { timedOut: false }
	} catch (error) {
		if (isUserTimedOut) {
			return { timedOut: true }
		}
		throw error
	} finally {
		clearTimeout(agentTimeoutId)
		if (!isBackgrounded()) {
			clearTimeout(userTimeoutRef.id)
		}
	}
}

/**
 * Format the final tool response tuple for a terminal execution.
 */
function formatTerminalExecutionResult({
	message,
	completed,
	exitDetails,
	persistedResult,
	result,
	workingDir,
	getCurrentWorkingDir,
}: {
	message: { text?: string; images?: string[] } | undefined
	completed: boolean
	exitDetails: ExitCodeDetails | undefined
	persistedResult: PersistedCommandOutput | undefined
	result: string
	workingDir: string
	getCurrentWorkingDir: () => string
}): [boolean, ToolResponse] {
	if (message) {
		const { text, images } = message

		return [
			true,
			formatResponse.toolResult(
				[
					`Command is still running in terminal from '${getCurrentWorkingDir()}'.`,
					result.length > 0 ? `Here's the output so far:\n${result}\n` : "\n",
					`<user_message>\n${text}\n</user_message>`,
				].join("\n"),
				images,
			),
		]
	}

	if (completed || exitDetails) {
		const currentWorkingDir = getCurrentWorkingDir()

		// Use persisted output format when output was truncated and spilled to disk
		if (persistedResult?.truncated) {
			return [false, formatPersistedOutput(persistedResult, exitDetails, currentWorkingDir)]
		}

		// Use inline format for small outputs (original behavior with exit status)
		const exitStatus = formatExitStatus(exitDetails)
		let output = result

		if (exitDetails === undefined) {
			output += "<VSCE exitDetails == undefined: terminal output and command execution status is unknown.>"
		} else if (!exitDetails.signalName && exitDetails.exitCode === undefined) {
			output += "<VSCE exit code is undefined: terminal output and command execution status is unknown.>"
		}

		return [
			false,
			`Command executed in terminal within working directory '${currentWorkingDir}'. ${exitStatus}\nOutput:\n${output}`,
		]
	}

	return [
		false,
		[
			`Command is still running in terminal ${workingDir ? ` from '${workingDir.toPosix()}'` : ""}.`,
			result.length > 0 ? `Here's the output so far:\n${result}\n` : "\n",
			"You will be updated on the terminal status and new output in the future.",
		].join("\n"),
	]
}

/**
 * Format exit status from ExitCodeDetails
 */
function formatExitStatus(exitDetails: ExitCodeDetails | undefined): string {
	if (exitDetails === undefined) {
		return "Exit code: <undefined, notify user>"
	}

	if (exitDetails.signalName) {
		let status = `Process terminated by signal ${exitDetails.signalName}`
		if (exitDetails.coreDumpPossible) {
			status += " - core dump possible"
		}
		return status
	}

	if (exitDetails.exitCode === undefined) {
		return "Exit code: <undefined, notify user>"
	}

	let status = ""
	if (exitDetails.exitCode !== 0) {
		status += "Command execution was not successful, inspect the cause and adjust as needed.\n"
	}
	status += `Exit code: ${exitDetails.exitCode}`
	return status
}

/**
 * Format persisted output result for tool response when output was truncated
 */
function formatPersistedOutput(
	result: PersistedCommandOutput,
	exitDetails: ExitCodeDetails | undefined,
	workingDir: string,
): string {
	const exitStatus = formatExitStatus(exitDetails)
	const sizeStr = formatBytes(result.totalBytes)
	const artifactId = result.artifactPath ? path.basename(result.artifactPath) : ""

	return [
		`Command executed in '${workingDir}'. ${exitStatus}`,
		"",
		`Output (${sizeStr}) persisted. Artifact ID: ${artifactId}`,
		"",
		"Preview:",
		result.preview,
		"",
		"Use read_artifact tool to view full output if needed.",
	].join("\n")
}

/**
 * Format bytes to human-readable string
 */
function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

export const executeCommandTool = new ExecuteCommandTool()
