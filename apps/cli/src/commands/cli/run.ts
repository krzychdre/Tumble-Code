import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

import { createElement } from "react"

import { setLogger } from "@tumble-code/vscode-shim"
import {
	MAX_PARALLEL_TASKS_MAX_CONCURRENCY,
	PARALLEL_TASKS_NO_LIMIT,
	SECRET_STATE_KEYS,
	type ProviderSettings,
} from "@tumble-code/types"
import { debugLog, getDebugLogPath } from "@tumble-code/core/cli"

import {
	type CliSettings,
	FlagOptions,
	DEFAULT_FLAGS,
	MAX_COMMAND_EXECUTION_TIMEOUT_SECONDS,
	REASONING_EFFORTS,
	OutputFormat,
} from "@/types/index.js"
import { getOpenAiCodexAuthStatus } from "@/commands/auth/openai-codex.js"
import { isValidOutputFormat } from "@/types/json-events.js"
import { JsonEventEmitter } from "@/agent/json-event-emitter.js"

import {
	getSettingsPath,
	isSettingsFileReadableByOthers,
	loadSettings,
	resolveMcpSettingsPath,
} from "@/lib/storage/index.js"
import { cliSettingsMoved } from "@/lib/storage/migrate-cli-settings.js"
import { cloudApiUrlSetting } from "@/lib/auth/cloud-api-url.js"
import { applyTimeZoneSetting } from "@/lib/utils/time-zone.js"
import { readWorkspaceTaskSessions, resolveWorkspaceResumeSessionId } from "@/lib/task-history/index.js"
import { buildProviderOverride, findProfileProblem, readProfiles, startProfile } from "@/lib/utils/provider-config.js"
import { findCodeIndexProblems, resolveCodeIndexSettings } from "@/lib/utils/code-index-settings.js"
import { validateTerminalShellPath } from "@/lib/utils/shell.js"
import { getDefaultExtensionPath } from "@/lib/utils/extension.js"
import { isValidSessionId } from "@/lib/utils/session-id.js"
import { VERSION } from "@/lib/utils/version.js"
import { describePermissionMode, getPermissionMode } from "@/lib/utils/permissions.js"
import { CLEAR_SCREEN } from "@/ui/utils/clearTerminal.js"

import { ExtensionHost, ExtensionHostOptions } from "@/agent/index.js"
import { installProcessGuards } from "@/lib/process-guards.js"
import { formatCrashHint, formatCrashReport } from "@/lib/crash-report.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
function normalizeError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error))
}

/**
 * A command execution timeout as whole seconds, or undefined when the value is
 * not one. Strict on purpose: the extension turns "10m" into NaN and "" into
 * 0, and both silently remove the limit.
 */
function parseCommandExecutionTimeout(value: unknown): number | undefined {
	const seconds = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value

	return typeof seconds === "number" &&
		Number.isInteger(seconds) &&
		seconds >= 0 &&
		seconds <= MAX_COMMAND_EXECUTION_TIMEOUT_SECONDS
		? seconds
		: undefined
}

/** A profile to start from, as the settings file holds one, for the error that finds none. */
const PROFILE_EXAMPLE = `"profiles": { "current": "main", "list": { "main": { "apiProvider": "anthropic", "apiModelId": "claude-sonnet-5" } } }`

/**
 * What stops the session from starting on `settings`: the profile check /model
 * makes too, then the Codex sign-in. Returns the lines to print (the first
 * becomes the error line), or undefined when it can run.
 */
async function findStartProblem(
	settings: ProviderSettings,
	label: string,
	{ ephemeral }: { ephemeral: boolean },
): Promise<string[] | undefined> {
	const problem = findProfileProblem(settings, label)
	if (problem || settings.apiProvider !== "openai-codex") {
		return problem
	}

	// OAuth credentials live in persistent vscode-shim SecretStorage. An
	// ephemeral host starts with an empty store, so fail here with an
	// actionable message instead of a generic provider auth error.
	if (ephemeral) {
		return [
			"--ephemeral cannot be used with the openai-codex provider.",
			"Run `tumble auth codex login`, then retry without --ephemeral.",
		]
	}

	const authStatus = await getOpenAiCodexAuthStatus({ quiet: true })
	return authStatus.authenticated
		? undefined
		: ["OpenAI Codex is not authenticated.", "Run `tumble auth codex login`, then retry."]
}

/** The prompt and the session flags, checked against each other. */
interface PromptAndSession {
	prompt: string | undefined
	requestedSessionId: string | undefined
	requestedCreateSessionId: string | undefined
	isResumeRequested: boolean
}

/**
 * Whether stdin is a FIFO or a regular file. A pipe or a redirection is fed
 * until EOF, so its content is read to the end.
 */
function isStdinPipeOrFile(): boolean {
	try {
		const stats = fs.fstatSync(process.stdin.fd)
		return stats.isFIFO() || stats.isFile()
	} catch {
		return false
	}
}

/**
 * Read piped stdin when `--print` runs non-interactively. Resolves immediately
 * with `""` when stdin is a TTY, already ended, destroyed, or unreadable.
 * When `idleTimeoutMs` is set, resolves with `""` if no chunk arrives before
 * the timeout (used when a prompt argument is already set and stdin is neither
 * a FIFO nor a regular file).
 */
export async function readPipedStdin(
	stdin: NodeJS.ReadableStream & {
		isTTY?: boolean
		destroyed?: boolean
		readableEnded?: boolean
		readable?: boolean
	} = process.stdin,
	options: { idleTimeoutMs?: number } = {},
): Promise<string> {
	if (stdin.isTTY || stdin.destroyed || stdin.readableEnded || stdin.readable === false) {
		return ""
	}

	return new Promise<string>((resolve) => {
		const chunks: Buffer[] = []
		let settled = false
		let hasData = false
		let timer: ReturnType<typeof setTimeout> | undefined

		const cleanup = () => {
			if (timer) {
				clearTimeout(timer)
				timer = undefined
			}
			stdin.off("data", onData)
			stdin.off("end", onEnd)
			stdin.off("close", onEnd)
			stdin.off("error", onEnd)
		}

		const finish = (value: string) => {
			if (settled) return
			settled = true
			cleanup()
			resolve(value)
		}

		const onData = (chunk: Buffer | string) => {
			hasData = true
			if (timer) {
				clearTimeout(timer)
				timer = undefined
			}
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8"))
		}

		const onEnd = () => {
			finish(Buffer.concat(chunks).toString("utf-8"))
		}

		stdin.on("data", onData)
		stdin.once("end", onEnd)
		stdin.once("close", onEnd)
		stdin.once("error", onEnd)

		if (options.idleTimeoutMs !== undefined && options.idleTimeoutMs >= 0) {
			timer = setTimeout(() => {
				if (!hasData) {
					finish("")
				}
			}, options.idleTimeoutMs)
			timer.unref?.()
		}
	})
}

/** Combine an optional prompt argument with piped stdin content. */
export function combinePromptAndStdin(prompt: string | undefined, stdinContent: string): string | undefined {
	const trimmedStdin = stdinContent.trim()
	if (!trimmedStdin) {
		return prompt
	}
	return prompt ? `${prompt}\n\n${trimmedStdin}` : trimmedStdin
}

async function readPromptAndSession(
	promptArg: string | undefined,
	flagOptions: FlagOptions,
): Promise<PromptAndSession> {
	let prompt = promptArg

	if (flagOptions.promptFile) {
		if (!fs.existsSync(flagOptions.promptFile)) {
			console.error(`[CLI] Error: Prompt file does not exist: ${flagOptions.promptFile}`)
			process.exit(1)
		}

		prompt = fs.readFileSync(flagOptions.promptFile, "utf-8")
	}

	const requestedSessionId = flagOptions.sessionId?.trim()
	const requestedCreateSessionId = flagOptions.createWithSessionId?.trim()
	const shouldContinueSession = flagOptions.continue
	const isResumeRequested = Boolean(requestedSessionId || shouldContinueSession)

	if (flagOptions.print && !process.stdin.isTTY && !flagOptions.promptFile && !isResumeRequested) {
		// Process runners (Vitest, CI, agent tools) can pass an fd 0 that never
		// sends EOF: an idle socket, or a handle of another kind on Windows. A
		// prompt argument is enough to start there, so bound the wait for first
		// bytes then. A pipe or a redirection is excluded by isStdinPipeOrFile.
		const stdinContent = await readPipedStdin(
			process.stdin,
			prompt !== undefined && !isStdinPipeOrFile() ? { idleTimeoutMs: 50 } : undefined,
		)
		prompt = combinePromptAndStdin(prompt, stdinContent)
	}

	if (flagOptions.createWithSessionId !== undefined && !requestedCreateSessionId) {
		console.error("[CLI] Error: --create-with-session-id requires a non-empty session id")
		process.exit(1)
	}

	if (flagOptions.sessionId !== undefined && !requestedSessionId) {
		console.error("[CLI] Error: --session-id requires a non-empty session id")
		process.exit(1)
	}

	if (requestedCreateSessionId && !isValidSessionId(requestedCreateSessionId)) {
		console.error("[CLI] Error: --create-with-session-id must be a valid UUID session id")
		process.exit(1)
	}

	if (requestedSessionId && !isValidSessionId(requestedSessionId)) {
		console.error("[CLI] Error: --session-id must be a valid UUID session id")
		process.exit(1)
	}

	if (requestedCreateSessionId && isResumeRequested) {
		console.error("[CLI] Error: cannot use --create-with-session-id with --session-id/--continue")
		process.exit(1)
	}

	if (requestedSessionId && shouldContinueSession) {
		console.error("[CLI] Error: cannot use --session-id with --continue")
		process.exit(1)
	}

	if (flagOptions.resume && (flagOptions.print || isResumeRequested || requestedCreateSessionId || prompt)) {
		console.error(
			"[CLI] Error: --resume opens the interactive task picker; it cannot be combined with --print, a prompt, --session-id, --continue or --create-with-session-id",
		)
		process.exit(1)
	}

	if (isResumeRequested && prompt) {
		console.error("[CLI] Error: cannot use prompt or --prompt-file with --session-id/--continue")
		console.error("[CLI] Usage: tumble [--session-id <session-id> | --continue] [options]")
		process.exit(1)
	}

	return { prompt, requestedSessionId, requestedCreateSessionId, isResumeRequested }
}

/** The settings file, with its time zone applied. */
async function loadRunSettings(): Promise<CliSettings> {
	const settings = await loadSettings()
	applyTimeZoneSetting(settings, (message) => console.error(`[CLI] Warning: ignoring ${message}`))
	return settings
}

/**
 * The provider settings the session starts with and the override it sends,
 * from the profiles and the provider flags; prints and exits when it cannot
 * start. Problems with entries of the profiles section are only warned about:
 * the extension skips those entries too, and the CLI's shim would swallow its
 * warning.
 */
async function resolveStartProvider(settings: CliSettings, flagOptions: FlagOptions, mode: string) {
	const profiles = readProfiles(settings.profiles)
	for (const problem of profiles.problems) {
		console.error(`[CLI] Warning: ${getSettingsPath()}: skipped ${problem}`)
	}

	const holdsAKey = profiles.list.some(({ settings }) =>
		SECRET_STATE_KEYS.some((key) => (settings as Record<string, unknown>)[key]),
	)
	if (holdsAKey && (await isSettingsFileReadableByOthers())) {
		console.warn(
			`[CLI] Warning: ${getSettingsPath()} holds API keys and other users can read it. Run: chmod 600 ${getSettingsPath()}`,
		)
	}

	if (flagOptions.reasoningEffort !== undefined && !REASONING_EFFORTS.includes(flagOptions.reasoningEffort)) {
		console.error(
			`[CLI] Error: Invalid reasoning effort: ${flagOptions.reasoningEffort}, must be one of: ${REASONING_EFFORTS.join(", ")}`,
		)
		process.exit(1)
	}

	const profile = startProfile(profiles, mode)
	let flagOverride: ProviderSettings | undefined
	try {
		flagOverride = buildProviderOverride(flagOptions, profile?.settings, profiles.list)
	} catch (error) {
		console.error(`[CLI] Error: ${(error as Error).message}`)
		process.exit(1)
	}

	const startProviderSettings = flagOverride ?? profile?.settings
	if (!startProviderSettings) {
		console.error(`[CLI] Error: No provider profile for ${mode} mode in ${getSettingsPath()}.`)
		console.error("[CLI] Create one in the VS Code extension, or add one to the file, for example:")
		console.error(`[CLI]   ${PROFILE_EXAMPLE}`)
		console.error("[CLI] Or pass --provider and set the provider's key variable (for example ANTHROPIC_API_KEY).")
		process.exit(1)
	}

	const label = flagOverride ? "The provider flags" : `Profile "${profile!.name}" (${mode} mode)`
	const problem = await findStartProblem(startProviderSettings, label, { ephemeral: flagOptions.ephemeral })
	if (problem) {
		const [first, ...rest] = problem
		console.error(`[CLI] Error: ${first}`)
		for (const line of rest) {
			console.error(`[CLI] ${line}`)
		}
		process.exit(1)
	}

	// An --ephemeral run persists nothing; activating a profile would write the settings file.
	const providerOverride = flagOverride ?? (flagOptions.ephemeral ? startProviderSettings : undefined)
	return { startProviderSettings, providerOverride }
}

/** The mistake limit, the command timeout, the subagent cap and the terminal shell, from flags and settings. */
async function resolveRunLimits(settings: CliSettings, flagOptions: FlagOptions) {
	const rawConsecutiveMistakeLimit =
		flagOptions.consecutiveMistakeLimit ?? settings.consecutiveMistakeLimit ?? DEFAULT_FLAGS.consecutiveMistakeLimit
	const effectiveConsecutiveMistakeLimit = Number(rawConsecutiveMistakeLimit)

	if (!Number.isInteger(effectiveConsecutiveMistakeLimit) || effectiveConsecutiveMistakeLimit < 0) {
		console.error(
			`[CLI] Error: Invalid consecutive mistake limit: ${rawConsecutiveMistakeLimit}; must be a non-negative integer`,
		)
		process.exit(1)
	}

	const rawCommandExecutionTimeout =
		flagOptions.commandExecutionTimeout ??
		settings.commandExecutionTimeout ??
		settings.vscode?.settings?.commandExecutionTimeout ??
		DEFAULT_FLAGS.commandExecutionTimeout
	const effectiveCommandExecutionTimeout = parseCommandExecutionTimeout(rawCommandExecutionTimeout)

	if (effectiveCommandExecutionTimeout === undefined) {
		const source =
			flagOptions.commandExecutionTimeout !== undefined
				? "--command-execution-timeout"
				: `commandExecutionTimeout in ${getSettingsPath()}`
		console.error(
			`[CLI] Error: Invalid command execution timeout: ${JSON.stringify(rawCommandExecutionTimeout)}; ${source} must be a whole number of seconds from 0 (no limit) to ${MAX_COMMAND_EXECUTION_TIMEOUT_SECONDS}`,
		)
		process.exit(1)
	}

	const { maxParallelSubagents } = settings
	if (
		maxParallelSubagents !== undefined &&
		maxParallelSubagents !== PARALLEL_TASKS_NO_LIMIT &&
		!(
			Number.isInteger(maxParallelSubagents) &&
			maxParallelSubagents >= 0 &&
			maxParallelSubagents <= MAX_PARALLEL_TASKS_MAX_CONCURRENCY
		)
	) {
		console.error(
			`[CLI] Error: Invalid maxParallelSubagents in ${getSettingsPath()}: ${JSON.stringify(maxParallelSubagents)}; must be a whole number from 0 to ${MAX_PARALLEL_TASKS_MAX_CONCURRENCY} (0 or 1 turns subagents off), or ${PARALLEL_TASKS_NO_LIMIT} for no limit`,
		)
		process.exit(1)
	}

	let terminalShell: string | undefined
	if (flagOptions.terminalShell !== undefined) {
		const validatedTerminalShell = await validateTerminalShellPath(flagOptions.terminalShell)

		if (!validatedTerminalShell.valid) {
			console.error(
				`[CLI] Warning: ignoring --terminal-shell "${flagOptions.terminalShell}" (${validatedTerminalShell.reason})`,
			)
		} else {
			terminalShell = validatedTerminalShell.shellPath
		}
	}

	return {
		consecutiveMistakeLimit: effectiveConsecutiveMistakeLimit,
		commandExecutionTimeout: effectiveCommandExecutionTimeout,
		maxParallelSubagents,
		terminalShell,
	}
}

/** Everything a run needs after the flags and the settings have been read and checked. */
interface RunOptions {
	flagOptions: FlagOptions
	prompt: string | undefined
	requestedCreateSessionId: string | undefined
	isResumeRequested: boolean
	resolvedResumeSessionId: string | undefined
	outputFormat: OutputFormat
	exitOnComplete: boolean
	extensionHostOptions: ExtensionHostOptions
	/** What the TUI shows until the extension reports the provider settings it runs. */
	startProviderSettings: ProviderSettings
	/** Named in every crash report: the debug log, or how to get one (§4). */
	crashHintOptions: { debug: boolean; logPath: string }
}

async function resolveRunOptions(
	promptArg: string | undefined,
	flagOptions: FlagOptions,
	isTuiEnabled: boolean,
	isTuiSupported: boolean,
): Promise<RunOptions> {
	const { prompt, requestedSessionId, requestedCreateSessionId, isResumeRequested } = await readPromptAndSession(
		promptArg,
		flagOptions,
	)

	// The interactive session starts on a clean screen. This runs before any
	// warning below is printed, so the clear never hides one of them, and
	// before ink draws its first frame, so writing to stdout directly is safe.
	// The notice of the move of cli-settings.json (index.ts) stays readable.
	if (isTuiEnabled && !cliSettingsMoved) {
		process.stdout.write(CLEAR_SCREEN)
	}

	const settings = await loadRunSettings()

	const mode = flagOptions.mode || settings.mode || DEFAULT_FLAGS.mode
	const { startProviderSettings, providerOverride } = await resolveStartProvider(settings, flagOptions, mode)

	// Workspace precedence: explicit -w/--workspace wins; bare runs always use
	// the current working directory. The workspace is intentionally NEVER read
	// from persisted settings: `tumble` must follow the directory it is run
	// in, so a persisted workspace could never override pwd (decision A1 of
	// ai_plans/archive/2026-08/2026-08-04_cli-bare-run-settings-sync.md).
	const effectiveWorkspacePath = flagOptions.workspace ? path.resolve(flagOptions.workspace) : process.cwd()
	const legacyRequireApprovalFromSettings =
		settings.requireApproval ??
		(settings.dangerouslySkipPermissions === undefined ? undefined : !settings.dangerouslySkipPermissions)
	const effectiveRequireApproval = flagOptions.requireApproval || legacyRequireApprovalFromSettings || false
	const effectiveExitOnComplete = flagOptions.print || flagOptions.oneshot || settings.oneshot || false
	const limits = await resolveRunLimits(settings, flagOptions)

	const codeIndexProblems = findCodeIndexProblems(settings.codeIndex)
	if (codeIndexProblems.length > 0) {
		for (const problem of codeIndexProblems) {
			console.error(`[CLI] Error: ${problem} (in ${getSettingsPath()})`)
		}
		process.exit(1)
	}

	const extensionHostOptions: ExtensionHostOptions = {
		mode,
		...limits,
		providerOverride,
		vscodeSettings: settings.vscode?.settings,
		workspacePath: effectiveWorkspacePath,
		extensionPath: path.resolve(flagOptions.extension || getDefaultExtensionPath(__dirname)),
		mcpSettingsPath: resolveMcpSettingsPath(settings.mcpSettingsPath),
		cloudApiUrl: cloudApiUrlSetting(settings, (message) => console.error(`[CLI] Warning: ignoring ${message}`)),
		nonInteractive: !effectiveRequireApproval,
		exitOnError: flagOptions.exitOnError,
		ephemeral: flagOptions.ephemeral,
		debug: flagOptions.debug,
	}

	const { codeIndexSettings, warnings: codeIndexWarnings } = resolveCodeIndexSettings(settings)
	for (const warning of codeIndexWarnings) {
		console.error(`[CLI] Warning: ${warning} (in ${getSettingsPath()})`)
	}
	extensionHostOptions.codeIndexSettings = codeIndexSettings

	if (!fs.existsSync(extensionHostOptions.workspacePath)) {
		console.error(`[CLI] Error: Workspace path does not exist: ${extensionHostOptions.workspacePath}`)
		process.exit(1)
	}

	// Validate output format
	const outputFormat: OutputFormat = (flagOptions.outputFormat as OutputFormat) || "text"

	if (!isValidOutputFormat(outputFormat)) {
		console.error(
			`[CLI] Error: Invalid output format: ${flagOptions.outputFormat}; must be one of: text, json, stream-json`,
		)
		process.exit(1)
	}

	// Output format only works with --print mode
	if (outputFormat !== "text" && !flagOptions.print && isTuiSupported) {
		console.error("[CLI] Error: --output-format requires --print mode")
		console.error("[CLI] Usage: tumble --print --output-format json")
		process.exit(1)
	}

	let resolvedResumeSessionId: string | undefined

	if (isResumeRequested) {
		const workspaceSessions = await readWorkspaceTaskSessions(effectiveWorkspacePath)
		try {
			resolvedResumeSessionId = resolveWorkspaceResumeSessionId(workspaceSessions, requestedSessionId)
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			console.error(`[CLI] Error: ${message}`)
			process.exit(1)
		}
	}

	if (!isTuiEnabled) {
		if (!prompt && !isResumeRequested) {
			if (flagOptions.print) {
				console.error("[CLI] Error: no prompt provided")
				console.error("[CLI] Usage: tumble --print [options] <prompt>")
			} else {
				console.error("[CLI] Error: prompt is required in non-interactive mode")
				console.error("[CLI] Usage: tumble <prompt> [options]")
				console.error("[CLI] Run without -p for interactive mode")
			}

			process.exit(1)
		}

		if (!flagOptions.print) {
			console.warn("[CLI] TUI disabled (no TTY support), falling back to print mode")
		}
	}

	return {
		flagOptions,
		prompt,
		requestedCreateSessionId,
		isResumeRequested,
		resolvedResumeSessionId,
		outputFormat,
		exitOnComplete: effectiveExitOnComplete,
		extensionHostOptions,
		startProviderSettings,
		crashHintOptions: { debug: flagOptions.debug, logPath: getDebugLogPath() },
	}
}

async function runTui({
	flagOptions,
	prompt,
	requestedCreateSessionId,
	resolvedResumeSessionId,
	exitOnComplete,
	extensionHostOptions,
	startProviderSettings,
	crashHintOptions,
}: RunOptions): Promise<void> {
	try {
		const { render } = await import("ink")
		const { App } = await import("../../ui/App.js")
		const { createImageStdout } = await import("../../ui/utils/imageStdout.js")
		const { createDockedStdout } = await import("../../ui/utils/dockedStdout.js")
		const { TuiErrorBoundary } = await import("../../ui/components/TuiErrorBoundary.js")
		const { GraphicsContext } = await import("../../ui/graphics/GraphicsContext.js")
		const { probeTerminalGraphics } = await import("../../ui/graphics/terminalProbe.js")

		// Asked before ink takes stdin over: the terminal answers on stdin.
		const graphics = await probeTerminalGraphics({ stdin: process.stdin, stdout: process.stdout })
		debugLog("[CLI] terminal graphics", graphics)
		// The model learns from the system prompt what reaches the user.
		extensionHostOptions.display = graphics.protocol ? "images" : "text"

		const instance = render(
			createElement(
				GraphicsContext.Provider,
				{ value: { ...graphics, baseDir: extensionHostOptions.workspacePath } },
				createElement(
					TuiErrorBoundary,
					{
						// A render crash is reported once here; the guards'
						// uncaughtException handler does not fire for it. The
						// fallback stays on screen, so the hint goes there and
						// the stack goes into the debug log (a no-op without
						// --debug, which is what the hint then suggests).
						onError: (error: Error) => debugLog("[CLI] TUI crashed", error.stack || error.message),
						hint: formatCrashHint(crashHintOptions),
					},
					createElement(App, {
						...extensionHostOptions,
						initialPrompt: prompt,
						initialTaskId: requestedCreateSessionId,
						initialSessionId: resolvedResumeSessionId,
						exitOnComplete,
						openResumePicker: flagOptions.resume,
						startProviderSettings,
						version: VERSION,
						createExtensionHost: (opts: ExtensionHostOptions) => new ExtensionHost(opts),
					}),
				),
			),
			{
				// Handle Ctrl+C in App component for double-press exit.
				exitOnCtrlC: false,
				// Diff frames per line instead of erase-all + rewrite:
				// ink's standard log-update repaints the whole dynamic
				// region every frame, which blinks on each spinner tick
				// and stream chunk.
				incrementalRendering: true,
				// Dock the frame to the bottom terminal row: ink alone leaves it
				// floating right under the transcript on short screens.
				stdout: createDockedStdout(createImageStdout(process.stdout)),
			},
		)

		// The TUI installs no handlers of its own anywhere else: without
		// these, a crash or `kill` left the terminal in raw mode (no
		// unmount) and --ephemeral storage leaked in /tmp. Cleanup unmounts
		// the renderer, whose teardown restores the terminal, then lets the
		// App's own host disposal (useExtensionHost's unmount effect) run.
		// The exit timeout bounds a hung dispose so the guard cannot strand
		// the terminal either. Normal exits go through App's Ctrl+C
		// handler (exitOnCtrlC is false); SIGINT reaches this handler only
		// when no useInput consumer is alive to see it.
		//
		// A crash is only recorded in onError and printed after the
		// unmount: before it, ink owns the screen, and console.error is
		// routed into the debug log by the host's quiet mode.
		let crash: { error: unknown; source: string } | undefined

		installProcessGuards({
			onCleanup: async () => {
				instance.unmount()
				// Give the unmount effects (host dispose, transcript
				// detach) a tick to run before the process goes away.
				await new Promise((resolve) => setImmediate(resolve))

				if (crash) {
					process.stderr.write(formatCrashReport(crash.error, { source: crash.source, ...crashHintOptions }))
				}
			},
			onError: (error, source) => {
				crash ??= { error, source }
				debugLog(`[CLI] ${source}`, error instanceof Error ? error.stack || error.message : String(error))
			},
		})
	} catch (error) {
		process.stderr.write(formatCrashReport(error, { source: "starting the TUI", ...crashHintOptions }))
		process.exit(1)
	}
}

async function runPrint({
	prompt,
	requestedCreateSessionId,
	isResumeRequested,
	resolvedResumeSessionId,
	outputFormat,
	extensionHostOptions,
	crashHintOptions,
}: RunOptions): Promise<void> {
	const useJsonOutput = outputFormat === "json" || outputFormat === "stream-json"

	// stderr, so the json and stream-json output on stdout stays valid JSON.
	process.stderr.write(`${describePermissionMode(getPermissionMode(extensionHostOptions.nonInteractive ?? false))}\n`)

	extensionHostOptions.disableOutput = useJsonOutput
	// Nobody answers an api_req_failed ask or cancels a retry in a print or JSON run that auto-approves.
	extensionHostOptions.unattended = extensionHostOptions.nonInteractive

	const host = new ExtensionHost(extensionHostOptions)
	const jsonEmitter = useJsonOutput ? new JsonEventEmitter({ mode: outputFormat as "json" | "stream-json" }) : null

	const emitRuntimeError = (error: Error, source?: string) => {
		const errorMessage = source ? `${source}: ${error.message}` : error.message

		if (useJsonOutput) {
			const errorEvent = { type: "error", id: Date.now(), content: errorMessage }
			process.stdout.write(JSON.stringify(errorEvent) + "\n")
			return
		}

		// process.stderr, not console.error: while the host is alive,
		// its quiet mode routes console.error into the debug log, so a
		// run without --debug never showed why it failed.
		const stack = error.stack ? `${error.stack}\n` : ""
		process.stderr.write(`[CLI] Error: ${errorMessage}\n${stack}${formatCrashHint(crashHintOptions)}\n`)
	}

	const flushStdout = async () => {
		try {
			if (!process.stdout.writable || process.stdout.destroyed) {
				return
			}

			await new Promise<void>((resolve, reject) => {
				process.stdout.write("", (error?: Error | null) => {
					if (error) {
						reject(error)
						return
					}

					resolve()
				})
			})
		} catch {
			// Best effort: shutdown should proceed even if stdout flush fails.
		}
	}

	// The same guard module the TUI uses (R6). Cleanup is one pass shared
	// by signals, crashes and the task loop's own exit paths: host dispose
	// + JSON emitter flush. The guards run it at most once.
	const disposeGuards = installProcessGuards({
		onCleanup: async (cause) => {
			if (!useJsonOutput && cause !== "dispose") {
				console.log(`\n[CLI] Received ${cause}, shutting down...`)
			}

			jsonEmitter?.detach()
			await host.dispose()

			if (jsonEmitter) {
				await jsonEmitter.flush()
			}
		},
		onError: (error, source) => emitRuntimeError(normalizeError(error), source),
	})

	try {
		await host.activate()
		await host.startSession()

		if (jsonEmitter) {
			jsonEmitter.attachToClient(host.client)
		}

		if (isResumeRequested) {
			await host.resumeTask(resolvedResumeSessionId!)
		} else {
			await host.runTask(prompt!, requestedCreateSessionId)
		}

		// The shared cleanup pass (host dispose + JSON flush) also removes
		// the guards, so nothing double-handles a late signal.
		await disposeGuards()
		await flushStdout()
		process.exit(0)
	} catch (error) {
		emitRuntimeError(normalizeError(error))
		await disposeGuards()
		await flushStdout()
		process.exit(1)
	}
}

export async function run(promptArg: string | undefined, flagOptions: FlagOptions) {
	setLogger({
		info: () => {},
		warn: () => {},
		error: () => {},
		debug: () => {},
	})

	const isTuiSupported = process.stdin.isTTY && process.stdout.isTTY
	const isTuiEnabled = !flagOptions.print && isTuiSupported
	const runOptions = await resolveRunOptions(promptArg, flagOptions, isTuiEnabled, isTuiSupported)

	if (isTuiEnabled) {
		await runTui(runOptions)
	} else {
		await runPrint(runOptions)
	}
}
