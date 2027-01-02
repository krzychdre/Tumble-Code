/**
 * ExtensionHost - Loads and runs the Tumble Code extension in CLI mode
 *
 * This class is a thin coordination layer responsible for:
 * 1. Creating the vscode-shim mock
 * 2. Loading the extension bundle via require()
 * 3. Activating the extension
 * 4. Wiring up managers for output, prompting, and ask handling
 */

import { createRequire } from "module"
import path from "path"
import { fileURLToPath } from "url"
import fs from "fs"
import { EventEmitter } from "events"

import pWaitFor from "p-wait-for"

import type {
	ClineMessage,
	ExtensionMessage,
	GlobalSettings,
	ProviderSettings,
	TumbleCodeSettings,
	WebviewMessage,
} from "@tumble-code/types"
import {
	CLI_RUNTIME_ENV,
	type CliDisplay,
	clearCliRuntimeGlobals,
	readCliRuntimeEnv,
	setCliRuntimeGlobals,
} from "@tumble-code/types"
import {
	createVSCodeAPI,
	IExtensionHost,
	ExtensionHostEventMap,
	setRuntimeConfig,
	setRuntimeConfigValues,
} from "@tumble-code/vscode-shim"
import { DebugLogger, setDebugLogEnabled } from "@tumble-code/core/cli"

import { DEFAULT_FLAGS } from "@/types/index.js"
import { findProfileProblem, readProfiles, type Profile } from "@/lib/utils/provider-config.js"
import { loadFakeAiProviderSettings } from "@/lib/utils/fake-ai-module.js"
import { getPermissionMode, getPermissionSettings } from "@/lib/utils/permissions.js"
import { getCliPackageRoot } from "@/lib/utils/cli-root.js"
import { resolveRipgrepPath } from "@/lib/utils/ripgrep.js"
import { VERSION } from "@/lib/utils/version.js"
import { lastMcpErrorLine, mcpServersFromMessage, takeNewMcpFailures } from "@/lib/utils/mcp-status.js"
import {
	createEphemeralStorageDir,
	getDefaultMcpSettingsPath,
	getSettingsPath,
	loadSettings,
} from "@/lib/storage/index.js"
import { restoreCloudPort } from "@/lib/auth/cloud-api-url.js"
import type { CodeIndexSettings } from "@/lib/utils/code-index-settings.js"
import { openExternal as openInBrowser } from "@/lib/utils/open-external.js"

import type { WaitingForInputEvent } from "./events.js"
import type { MessageDelivery } from "./transcript-deliveries.js"
import { UnattendedRetryCap } from "./api-retry.js"
import { ExtensionClient } from "./extension-client.js"
import { OutputManager } from "./output-manager.js"
import { TranscriptPrinter } from "./transcript-printer.js"
import { PromptManager } from "./prompt-manager.js"
import { AskDispatcher } from "./ask-dispatcher.js"

// Pre-configured logger for CLI message activity debugging.
const cliLogger = new DebugLogger("CLI")

// The CLI package root, the extension's appRoot; see getCliPackageRoot.
const __dirname = path.dirname(fileURLToPath(import.meta.url))

const CLI_PACKAGE_ROOT = getCliPackageRoot(__dirname)

export interface ExtensionHostOptions {
	mode: string
	consecutiveMistakeLimit?: number
	/** Seconds a shell command may run before the extension stops it; 0 means no limit. */
	commandExecutionTimeout?: number
	/** `maxParallelSubagents` of the settings file, the extension's parallelTasksMaxConcurrency. */
	maxParallelSubagents?: number
	/**
	 * The provider settings of every mode for this session (the provider
	 * flags, or the start profile of an --ephemeral run), kept in memory
	 * only. Without it each mode runs its provider profile from the settings
	 * file, as in VS Code.
	 */
	providerOverride?: ProviderSettings
	/** The editor's settings (`vscode.settings` of the settings file), applied under every other setting. */
	vscodeSettings?: Partial<GlobalSettings>
	/** The code index of the run (lib/utils/code-index-settings.ts), sent after the settings. */
	codeIndexSettings?: CodeIndexSettings
	workspacePath: string
	extensionPath: string
	/**
	 * File with the global MCP servers. Defaults to ~/.roo/mcp.json, so it
	 * never lives in the shim's storage (hidden, and temporary under
	 * --ephemeral).
	 */
	mcpSettingsPath?: string
	/**
	 * What the terminal UI can show of a reply, from its terminal probe; the
	 * system prompt tells the model (`ROO_CLI_DISPLAY`). Unset in print and
	 * JSON runs, which draw nothing.
	 */
	display?: CliDisplay
	/**
	 * Tumble Code Cloud API (`cloudApiUrl` in the settings file), applied as the
	 * `tumble-code.cloudApiUrl` setting before activation: the extension reads
	 * it once, early in `activate()`, and keys the stored sign-in by it.
	 */
	cloudApiUrl?: string
	nonInteractive?: boolean
	/**
	 * When true, uses a temporary storage directory that is cleaned up on exit.
	 */
	ephemeral: boolean
	debug: boolean
	terminalShell?: string
	/**
	 * When true, exit the process on API request errors instead of retrying.
	 */
	exitOnError?: boolean
	/**
	 * Nobody watches the run (print and JSON runs with auto-approval; the TUI
	 * answers and cancels itself). An api_req_failed ask then fails the run
	 * (runTask rejects, so the CLI exits with code 1) instead of waiting for an
	 * answer nobody gives, and so does an automatic retry past the cap a
	 * background task gets (UnattendedRetryCap).
	 */
	unattended?: boolean
	/**
	 * When true, completely disables all direct stdout/stderr output.
	 * Use this when running in TUI mode where Ink controls the terminal.
	 */
	disableOutput?: boolean
	/**
	 * When true, disables AskDispatcher so asks are not handled automatically.
	 * Set true ONLY in TUI mode where the UI answers asks directly; leave unset
	 * for `--print --output-format json` and `stream-json` so non-interactive
	 * asks still get dispatched.
	 */
	disableAskDispatcher?: boolean
	/**
	 * Opens a URL the extension hands to `vscode.env.openExternal` (the cloud
	 * sign-in page). Default: the platform's browser opener.
	 */
	openExternal?: (url: string) => Promise<boolean>
}

interface ExtensionModule {
	activate: (context: unknown) => Promise<unknown>
	deactivate?: () => Promise<void>
}

interface WebviewViewProvider {
	resolveWebviewView?(webviewView: unknown, context: unknown, token: unknown): void | Promise<void>
}

/**
 * The host's events: the shim's two, plus `openExternalUrl`, every URL the
 * extension opens in the browser (the TUI shows it, so a remote shell can open
 * it by hand).
 */
export interface CliExtensionHostEventMap extends ExtensionHostEventMap {
	openExternalUrl: string
}

export interface ExtensionHostInterface extends IExtensionHost<CliExtensionHostEventMap> {
	off<K extends keyof CliExtensionHostEventMap>(
		event: K,
		listener: (message: CliExtensionHostEventMap[K]) => void,
	): this
	client: ExtensionClient
	activate(): Promise<void>
	startSession(): Promise<void>
	runTask(prompt: string, taskId?: string): Promise<void>
	resumeTask(taskId: string): Promise<void>
	sendToExtension(message: WebviewMessage): void
	switchProfile(mode: string, name: string): Promise<ProfileSwitch>
	dispose(): Promise<void>
}

/** A /model switch, in effect when it resolves. */
export interface ProfileSwitch {
	profile: Profile
	/** Bound to the mode in the settings file; false: the session's override, for this session only. */
	saved: boolean
}

/** How long the extension may take to start a session: it reads the settings file and activates a profile. */
const SESSION_START_TIMEOUT_MS = 10_000

export class ExtensionHost extends EventEmitter implements ExtensionHostInterface {
	// Extension lifecycle.
	private vscode: ReturnType<typeof createVSCodeAPI> | null = null
	private extensionModule: ExtensionModule | null = null
	private options: ExtensionHostOptions
	private isReady = false
	private messageListener: ((message: ExtensionMessage) => void) | null = null
	private initialSettings: TumbleCodeSettings

	// Console suppression.
	private originalConsole: {
		log: typeof console.log
		warn: typeof console.warn
		error: typeof console.error
		debug: typeof console.debug
		info: typeof console.info
	} | null = null

	private originalProcessEmitWarning: typeof process.emitWarning | null = null
	private warningListener: (() => void) | null = null

	// Ephemeral storage.
	private ephemeralStorageDir: string | null = null

	// Undoes the `vscode` module hook installed by activate().
	private restoreModuleResolution: (() => void) | null = null

	// Environment variables this host sets for the extension, with the values
	// they had before, restored on dispose.
	private previousEnv = new Map<string, string | undefined>()

	// Idempotent disposal guard: concurrent and repeated dispose() calls share one pass.
	private disposePromise: Promise<void> | null = null

	// Whether this host enabled file-based debug logging (restored on dispose).
	private enabledDebugLog = false

	// Serializes cliSessionStart / cliSwitchProfile calls so replies never cross.
	private providerOpChain: Promise<void> = Promise.resolve()

	// MCP server failures already printed (see takeNewMcpFailures).
	private reportedMcpFailures = new Set<string>()

	// ==========================================================================
	// Managers - These do all the heavy lifting
	// ==========================================================================

	/**
	 * ExtensionClient: Single source of truth for agent loop state.
	 * Handles message processing and state detection.
	 */
	public readonly client: ExtensionClient

	/**
	 * OutputManager: writes print mode's lines (disabled for the TUI and JSON).
	 */
	private outputManager: OutputManager

	/**
	 * Print mode's transcript: the reducer's rows written to the terminal.
	 * Undefined when output is disabled (the TUI attaches its own sink).
	 */
	private printer: TranscriptPrinter | undefined

	// Streaming messages whose first partial was logged (debug log only).
	private loggedFirstPartial = new Set<number>()

	/**
	 * PromptManager: Handles all user input collection.
	 * Provides readline, yes/no, and timed prompts.
	 */
	private promptManager: PromptManager

	/**
	 * AskDispatcher: Routes asks to appropriate handlers.
	 * Uses type guards (isIdleAsk, isInteractiveAsk, etc.) from client module.
	 */
	private askDispatcher: AskDispatcher

	// ==========================================================================
	// Constructor
	// ==========================================================================

	constructor(options: ExtensionHostOptions) {
		super()

		this.options = { ...options }
		// Mark this process as CLI runtime so extension code can apply
		// CLI-specific behavior without affecting VS Code desktop usage.
		this.setProcessEnv(CLI_RUNTIME_ENV.runtime, "1")
		// Sent as `clientVersion` with the extension's cloud telemetry.
		this.setProcessEnv(CLI_RUNTIME_ENV.cliVersion, VERSION)
		// Global MCP servers come from the CLI's own file; the core reads the
		// variable in src/services/mcp/mcpSettingsPath.ts, before activation
		// is over, which is why it cannot wait for a webview message.
		this.setProcessEnv(CLI_RUNTIME_ENV.mcpSettingsPath, options.mcpSettingsPath ?? getDefaultMcpSettingsPath())
		if (options.display) {
			this.setProcessEnv(CLI_RUNTIME_ENV.display, options.display)
		}

		// Enable file-based debug logging only when --debug is passed.
		if (options.debug) {
			setDebugLogEnabled(true)
			this.enabledDebugLog = true
		}

		// Set up quiet mode early, before any extension code runs.
		// This suppresses console output from the extension during load.
		this.setupQuietMode()

		// Initialize client - single source of truth for agent state (including mode).
		this.client = new ExtensionClient({
			sendMessage: (msg) => this.sendToExtension(msg),
			debug: options.debug, // Enable debug logging in the client.
		})

		// Initialize output manager.
		this.outputManager = new OutputManager({ disabled: options.disableOutput })

		// Print mode reads the transcript the way the TUI does: the reducer
		// decides the rows, the printer writes them (D11).
		if (!options.disableOutput) {
			this.printer = new TranscriptPrinter(this.outputManager, () => this.options.nonInteractive ?? false)
			this.client.transcript.attach(this.printer)
		}

		// Initialize prompt manager with console mode callbacks.
		this.promptManager = new PromptManager({
			onBeforePrompt: () => this.restoreConsole(),
			onAfterPrompt: () => this.setupQuietMode(),
		})

		// Initialize ask dispatcher.
		this.askDispatcher = new AskDispatcher({
			outputManager: this.outputManager,
			promptManager: this.promptManager,
			sendMessage: (msg) => this.sendToExtension(msg),
			nonInteractive: options.nonInteractive,
			exitOnError: options.exitOnError,
			disabled: options.disableAskDispatcher, // TUI mode handles asks directly.
		})

		// Wire up client events.
		this.setupClientEventHandlers()

		// Feed the transcript reader every message the extension posts, from
		// now on. The client's own listener is added only after the extension
		// has activated (see activate), and the extension can post while it
		// activates; the transcript has to see those messages, as the TUI did
		// when it listened here before activate. The reader does nothing until
		// a consumer attaches to it.
		this.on("extensionWebviewMessage", (message: ExtensionMessage) => this.client.transcript.handleMessage(message))

		// Populate initial settings.
		const baseSettings: TumbleCodeSettings = {
			mode: this.options.mode,
			consecutiveMistakeLimit: this.options.consecutiveMistakeLimit ?? DEFAULT_FLAGS.consecutiveMistakeLimit,
			commandExecutionTimeout: this.options.commandExecutionTimeout ?? DEFAULT_FLAGS.commandExecutionTimeout,
			...(this.options.maxParallelSubagents !== undefined && {
				parallelTasksMaxConcurrency: this.options.maxParallelSubagents,
			}),
			enableCheckpoints: false,
		}

		this.initialSettings = {
			...this.options.vscodeSettings,
			...getPermissionSettings(getPermissionMode(this.options.nonInteractive ?? false)),
			...baseSettings,
		}

		if (this.options.terminalShell) {
			this.initialSettings.terminalShellIntegrationDisabled = true
			this.initialSettings.execaShellPath = this.options.terminalShell
		}
	}

	// ==========================================================================
	// Client Event Handlers
	// ==========================================================================

	/**
	 * Wire up client events to managers.
	 * The client emits events, managers handle them.
	 */
	private setupClientEventHandlers(): void {
		// Print mode's output comes from the transcript reader (see the
		// constructor); the client's deliveries only feed the debug log here.
		this.client.on("delivery", ({ message, update }) => this.logMessageDebug(message, update ? "updated" : "new"))

		// Handle waiting for input - delegate to AskDispatcher.
		this.client.on("waitingForInput", (event: WaitingForInputEvent) => {
			this.askDispatcher.handleAsk(event.message).catch((error: unknown) => {
				// A failed handler never answers the ask, and waitingForInput
				// fires only on the transition into waiting, so the run would
				// hang. Fail it through the client's error event, which
				// waitForTaskCompletion rejects on (run.ts exits 1).
				const err = error instanceof Error ? error : new Error(String(error))
				this.client.getEmitter().emit("error", err)
			})
		})
	}

	// ==========================================================================
	// Logging + Console Suppression
	// ==========================================================================

	private setupQuietMode(): void {
		// Skip if already set up
		if (this.originalConsole) {
			return
		}

		// Suppress node warnings.
		this.originalProcessEmitWarning = process.emitWarning
		process.emitWarning = () => {}
		this.warningListener = () => {}
		process.on("warning", this.warningListener)

		// Suppress console output.
		this.originalConsole = {
			log: console.log,
			warn: console.warn,
			error: console.error,
			debug: console.debug,
			info: console.info,
		}

		console.log = () => {}
		console.warn = () => {}
		console.debug = () => {}
		console.info = () => {}
		// Route console.error to the file-based debug log instead of the
		// terminal. Extension code logs raw stacks via console.error (e.g.
		// provider API errors in handleProviderError); in the TUI ink's
		// patchConsole prints those straight into the transcript. The
		// user-facing surfacing already happens through the task loop's
		// ask/error UI — the dump is diagnostics, so it belongs in
		// ~/.roo/cli-debug.log (written when --debug is passed).
		console.error = (...args: unknown[]) => {
			cliLogger.error(
				"console.error",
				args.map((arg) => (arg instanceof Error ? (arg.stack ?? String(arg)) : arg)),
			)
		}
	}

	private restoreConsole(): void {
		if (!this.originalConsole) {
			return
		}

		console.log = this.originalConsole.log
		console.warn = this.originalConsole.warn
		console.error = this.originalConsole.error
		console.debug = this.originalConsole.debug
		console.info = this.originalConsole.info
		this.originalConsole = null

		if (this.warningListener) {
			process.off("warning", this.warningListener)
			this.warningListener = null
		}

		if (this.originalProcessEmitWarning) {
			process.emitWarning = this.originalProcessEmitWarning
			this.originalProcessEmitWarning = null
		}
	}

	private logMessageDebug(msg: ClineMessage, type: "new" | "updated"): void {
		if (msg.partial) {
			if (!this.loggedFirstPartial.has(msg.ts)) {
				this.loggedFirstPartial.add(msg.ts)
				cliLogger.debug("message:start", { ts: msg.ts, type: msg.say || msg.ask })
			}
		} else {
			cliLogger.debug(`message:${type === "new" ? "new" : "complete"}`, { ts: msg.ts, type: msg.say || msg.ask })
			this.loggedFirstPartial.delete(msg.ts)
		}
	}

	// ==========================================================================
	// Extension Lifecycle
	// ==========================================================================

	public async activate(): Promise<void> {
		const bundlePath = path.join(this.options.extensionPath, "extension.js")

		if (!fs.existsSync(bundlePath)) {
			await this.dispose()
			throw new Error(`Extension bundle not found at: ${bundlePath}`)
		}

		try {
			// The integration suite's scripted model (see fake-ai-module.ts), the
			// session's override in place of whatever the flags and the profiles say.
			const fakeAiSettings = await loadFakeAiProviderSettings()

			if (fakeAiSettings) {
				this.options.providerOverride = fakeAiSettings
			}

			let storageDir: string | undefined

			if (this.options.ephemeral) {
				this.ephemeralStorageDir = await createEphemeralStorageDir()
				storageDir = this.ephemeralStorageDir
			}

			// The extension takes ripgrep from ROO_RIPGREP_PATH first: the
			// @vscode/ripgrep platform package is not under the CLI root with pnpm.
			const ripgrepPath = await resolveRipgrepPath()

			if (ripgrepPath) {
				this.setProcessEnv(CLI_RUNTIME_ENV.ripgrepPath, ripgrepPath)
			}

			// Create VSCode API mock.
			this.vscode = createVSCodeAPI(this.options.extensionPath, this.options.workspacePath, undefined, {
				appRoot: CLI_PACKAGE_ROOT,
				storageDir,
				openExternal: (url) => this.openExternalUrl(url),
			})
			setCliRuntimeGlobals({ vscode: this.vscode, extensionHost: this })

			// Before activate(): markWebviewReady's settings arrive too late for the
			// cloud URL (the extension syncs it once and gets no change event).
			if (this.options.cloudApiUrl) {
				setRuntimeConfig("tumble-code", "cloudApiUrl", this.options.cloudApiUrl)
			}

			// Set up module resolution.
			const require = createRequire(import.meta.url)
			const Module = require("module")
			const originalResolve = Module._resolveFilename

			Module._resolveFilename = function (request: string, parent: unknown, isMain: boolean, options: unknown) {
				if (request === "vscode") return "vscode-mock"
				return originalResolve.call(this, request, parent, isMain, options)
			}

			require.cache["vscode-mock"] = {
				id: "vscode-mock",
				filename: "vscode-mock",
				loaded: true,
				exports: this.vscode,
				children: [],
				paths: [],
				path: "",
				isPreloading: false,
				parent: null,
				require: require,
			} as unknown as NodeJS.Module

			// The hook stays until dispose: the extension also requires "vscode"
			// lazily after activation (the cloud package's importVscode, on
			// sign-in), and Node's resolve cache does not remember a module that
			// was only ever served from require.cache.
			this.restoreModuleResolution = () => {
				Module._resolveFilename = originalResolve
				delete require.cache["vscode-mock"]
			}

			try {
				this.extensionModule = require(bundlePath) as ExtensionModule
			} catch (error) {
				this.restoreModuleResolution()
				this.restoreModuleResolution = null

				throw new Error(
					`Failed to load extension bundle: ${error instanceof Error ? error.message : String(error)}`,
				)
			}

			try {
				await this.extensionModule.activate(this.vscode.context)
			} catch (error) {
				throw new Error(
					`Failed to activate extension: ${error instanceof Error ? error.message : String(error)}`,
				)
			}

			// Set up message listener - forward all messages to client.
			this.messageListener = (message: ExtensionMessage) => {
				this.reportMcpFailures(message)
				this.client.handleMessage(message)
			}
			this.on("extensionWebviewMessage", this.messageListener)

			await pWaitFor(() => this.isReady, { interval: 100, timeout: 10_000 })
		} catch (error) {
			await this.dispose()
			throw error
		}
	}

	/**
	 * Print mode: tell the user on stderr when an MCP server fails to start,
	 * which they otherwise never learn. The output manager is disabled in the
	 * TUI (which shows its own notice) and for JSON output.
	 */
	private reportMcpFailures(message: ExtensionMessage): void {
		const servers = mcpServersFromMessage(message)

		if (!servers) {
			return
		}

		for (const server of takeNewMcpFailures(servers, this.reportedMcpFailures)) {
			this.outputManager.outputError(
				"[mcp]",
				`server "${server.name}" (${server.source ?? "global"}) failed to start: ${lastMcpErrorLine(server)}`,
			)
		}
	}

	/**
	 * `vscode.env.openExternal` for the extension: tells listeners (the TUI
	 * shows the URL) and opens the browser. Always reports success, so the
	 * extension goes on waiting for the browser even when no opener ran: the
	 * URL is on screen.
	 */
	private async openExternalUrl(openedUrl: string): Promise<boolean> {
		const cloudApiUrl = this.options.cloudApiUrl ?? readCliRuntimeEnv(process.env).cloudApiUrl
		const url = cloudApiUrl ? restoreCloudPort(openedUrl, cloudApiUrl) : openedUrl

		this.emit("openExternalUrl", url)
		await (this.options.openExternal ?? openInBrowser)(url).catch(() => false)
		return true
	}

	public registerWebviewProvider(_viewId: string, _provider: WebviewViewProvider): void {}

	public unregisterWebviewProvider(_viewId: string): void {}

	public markWebviewReady(): void {
		this.isReady = true

		// Apply CLI settings to the runtime config and context proxy BEFORE
		// sending webviewDidLaunch, so its handler reads them.
		setRuntimeConfigValues("tumble-code", this.initialSettings as Record<string, unknown>)
		this.sendToExtension({ type: "updateSettings", updatedSettings: this.initialSettings })

		// Saved as the VS Code code index settings save it, so the extension starts or stops indexing.
		if (this.options.codeIndexSettings) {
			this.sendToExtension({
				type: "saveCodeIndexSettingsAtomic",
				codeIndexSettings: this.options.codeIndexSettings,
			})
		}

		// Now trigger extension initialization. The context proxy should already
		// have CLI-provided values when the webviewDidLaunch handler runs.
		this.sendToExtension({ type: "webviewDidLaunch" })
	}

	/**
	 * Start the session in its mode, before its first task: the extension runs
	 * the mode's profile, or the override for every mode. Webview messages run
	 * concurrently in the extension, so a task sent earlier could start on
	 * another provider. Rejects with the extension's error.
	 */
	public startSession(): Promise<void> {
		return this.sendSessionStart(this.options.mode, this.options.providerOverride)
	}

	private sendSessionStart(mode: string, override: ProviderSettings | undefined): Promise<void> {
		return this.sendAndAwaitProvider({ type: "cliSessionStart", text: mode, apiConfiguration: override })
	}

	/** Sends `message` and waits until the extension has set the session's provider. Rejects with its error. */
	private sendAndAwaitProvider(message: WebviewMessage): Promise<void> {
		return this.runSerializedProviderOp(() => this.awaitProviderMessage(message))
	}

	private runSerializedProviderOp<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.providerOpChain.then(operation, operation)
		this.providerOpChain = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}

	/**
	 * Run profile `name` of the settings file in `mode` (the TUI's /model).
	 * It is bound to the mode in the file, as the VS Code profile menu binds
	 * it, so VS Code and later sessions run it there too. A session with an
	 * override runs it in every mode instead, for this session only. A profile
	 * the CLI cannot run is rejected before anything changes.
	 */
	public async switchProfile(mode: string, name: string): Promise<ProfileSwitch> {
		return this.runSerializedProviderOp(async () => {
			const profile = readProfiles((await loadSettings()).profiles).list.find((entry) => entry.name === name)
			if (!profile) {
				throw new Error(`no profile named "${name}" in ${getSettingsPath()}`)
			}

			const problem = findProfileProblem(profile.settings, `Profile "${name}"`)
			if (problem) {
				throw new Error(problem.join(" "))
			}

			if (this.options.providerOverride) {
				const previousOverride = this.options.providerOverride
				this.options.providerOverride = profile.settings
				try {
					await this.awaitProviderMessage({
						type: "cliSessionStart",
						text: mode,
						apiConfiguration: profile.settings,
					})
				} catch (error) {
					this.options.providerOverride = previousOverride
					throw error
				}
				return { profile, saved: false }
			}

			await this.awaitProviderMessage({ type: "cliSwitchProfile", text: name })
			return { profile, saved: true }
		})
	}

	private async awaitProviderMessage(message: WebviewMessage): Promise<void> {
		let reply: { error: string | undefined } | undefined
		let clientError: Error | undefined
		const listener = (incoming: ExtensionMessage) => {
			if (incoming.type === "cliSessionStarted") {
				reply = { error: incoming.text }
			}
		}
		const offError = this.client.on("error", (error) => {
			clientError = error
		})

		this.on("extensionWebviewMessage", listener)
		try {
			this.sendToExtension(message)
			await pWaitFor(() => reply !== undefined || clientError !== undefined, {
				interval: 25,
				timeout: SESSION_START_TIMEOUT_MS,
			})
		} finally {
			this.off("extensionWebviewMessage", listener)
			offError()
		}

		if (clientError) {
			throw clientError
		}
		if (reply!.error) {
			throw new Error(reply!.error)
		}
	}

	public isInInitialSetup(): boolean {
		return !this.isReady
	}

	// ==========================================================================
	// Message Handling
	// ==========================================================================

	public sendToExtension(message: WebviewMessage): void {
		if (!this.isReady) {
			throw new Error("You cannot send messages to the extension before it is ready")
		}

		this.emit("webviewMessage", message)
	}

	// ==========================================================================
	// Task Management
	// ==========================================================================

	private waitForTaskCompletion(): Promise<void> {
		return new Promise((resolve, reject) => {
			const completeHandler = () => {
				cleanup()
				resolve()
			}

			const errorHandler = (error: Error) => {
				cleanup()
				reject(error)
			}

			const startErrorHandler = (message: ExtensionMessage) => {
				if (message.type === "taskStartError") {
					cleanup()
					reject(new Error(message.error || "Failed to start task"))
				}
			}

			const cleanup = () => {
				this.client.off("taskCompleted", completeHandler)
				this.client.off("error", errorHandler)
				this.off("extensionWebviewMessage", startErrorHandler)

				if (deliveryHandler) {
					this.client.off("delivery", deliveryHandler)
				}

				if (waitingHandler) {
					this.client.off("waitingForInput", waitingHandler)
				}
			}

			// When exitOnError is enabled, listen for api_req_retry_delayed messages
			// (sent by Task.ts during auto-approval retry backoff) and exit
			// immediately; an unattended run exits after the retry cap. Every new
			// one counts, not only the last message of a push, but not an old one
			// in a resumed task's history.
			let deliveryHandler: ((delivery: MessageDelivery) => void) | null = null

			if (this.options.exitOnError) {
				deliveryHandler = ({ message: msg, history }: MessageDelivery) => {
					if (!history && msg.type === "say" && msg.say === "api_req_retry_delayed") {
						cleanup()
						reject(new Error(msg.text?.split("\n")[0] || "API request failed"))
					}
				}

				this.client.on("delivery", deliveryHandler)
			} else if (this.options.unattended) {
				const retryCap = new UnattendedRetryCap()
				deliveryHandler = ({ message: msg, history }: MessageDelivery) => {
					const failure = history ? undefined : retryCap.observe(msg)
					if (failure) {
						cleanup()
						reject(new Error(failure))
					}
				}

				this.client.on("delivery", deliveryHandler)
			}

			// An api_req_failed ask in an unattended run (or with --exit-on-error)
			// has nobody to answer it. With auto-approval on the core asks it only
			// for errors a retry cannot fix (401, 403, 404), so fail the run.
			let waitingHandler: ((event: WaitingForInputEvent) => void) | null = null

			if (this.options.unattended || this.options.exitOnError) {
				waitingHandler = (event: WaitingForInputEvent) => {
					if (event.ask === "api_req_failed") {
						cleanup()
						reject(new Error(`API request failed: ${event.message.text || "unknown error"}`))
					}
				}

				this.client.on("waitingForInput", waitingHandler)
			}

			this.client.once("taskCompleted", completeHandler)
			this.client.once("error", errorHandler)
			this.on("extensionWebviewMessage", startErrorHandler)
		})
	}

	public async runTask(prompt: string, taskId?: string): Promise<void> {
		if (!this.isReady) {
			throw new Error("You cannot send messages to the extension before it is ready")
		}
		const completion = this.waitForTaskCompletion()
		this.sendToExtension({ type: "newTask", text: prompt, taskId })
		return completion
	}

	public async resumeTask(taskId: string): Promise<void> {
		if (!this.isReady) {
			throw new Error("You cannot send messages to the extension before it is ready")
		}
		// Print mode and the JSON output show what the task does from here on,
		// not its history.
		this.printer?.beginHistoryReplay()
		this.client.beginHistoryReplay()
		const completion = this.waitForTaskCompletion()
		this.sendToExtension({ type: "showTaskWithId", text: taskId })
		return completion
	}

	// ==========================================================================
	// Cleanup
	// ==========================================================================

	dispose(): Promise<void> {
		if (!this.disposePromise) {
			this.disposePromise = this.performDispose()
		}

		return this.disposePromise
	}

	private async performDispose(): Promise<void> {
		this.isReady = false

		// Clear managers.
		this.askDispatcher.clear()

		// Remove message listener.
		if (this.messageListener) {
			this.off("extensionWebviewMessage", this.messageListener)
			this.messageListener = null
		}

		// Reset client.
		this.client.reset()

		// Deactivate extension.
		if (this.extensionModule?.deactivate) {
			try {
				await this.extensionModule.deactivate()
			} catch {
				// NO-OP
			}
		}

		this.restoreModuleResolution?.()
		this.restoreModuleResolution = null

		// Clear references.
		this.vscode = null
		this.extensionModule = null

		// Clear globals.
		clearCliRuntimeGlobals()

		// Restore console.
		this.restoreConsole()

		// Restore debug logging flag if this host enabled it.
		if (this.enabledDebugLog) {
			setDebugLogEnabled(false)
			this.enabledDebugLog = false
		}

		// Clean up ephemeral storage.
		if (this.ephemeralStorageDir) {
			try {
				await fs.promises.rm(this.ephemeralStorageDir, { recursive: true, force: true })
				this.ephemeralStorageDir = null
			} catch {
				// NO-OP
			}
		}

		// Restore the environment for process hygiene in tests.
		for (const [name, value] of this.previousEnv) {
			if (value === undefined) {
				delete process.env[name]
			} else {
				process.env[name] = value
			}
		}

		this.previousEnv.clear()
	}

	private setProcessEnv(name: string, value: string): void {
		if (!this.previousEnv.has(name)) {
			this.previousEnv.set(name, process.env[name])
		}

		process.env[name] = value
	}
}
