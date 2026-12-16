import * as vscode from "vscode"
import * as path from "path"

import { loadOptionalEnvFile } from "./utils/fs"

// Development-only .env next to the extension; production builds do not ship one.
loadOptionalEnvFile(path.join(__dirname, "..", ".env"))

import { type CloudUserInfo, type AuthState, readCliRuntimeEnv, formatLanguage } from "@tumble-code/types"
import { CloudService } from "@tumble-code/cloud"
import { TelemetryService } from "@tumble-code/telemetry"
import { customToolRegistry } from "@tumble-code/core"

import "./utils/path" // Necessary to have access to String.prototype.toPosix.
import { initializeNetworkProxy } from "./utils/networkProxy"

import { Package } from "./shared/package"
import { syncCloudUrls, registerCloudUrlsSubscription } from "./activate/cloud-urls"
import { ContextProxy } from "./core/config/ContextProxy"
import { CloudSecretValues } from "./core/config/CloudSecretValues"
import { initMemoryPaths } from "./core/memory/paths"
import { ClineProvider } from "./core/webview/ClineProvider"
import { panelRegistry } from "./core/webview/panelRegistry"
import { flushPendingClineMessageSaves } from "./core/task/TaskMessageLog"
import { DIFF_VIEW_URI_SCHEME } from "./integrations/editor/DiffViewProvider"
import { Terminal } from "./integrations/terminal/Terminal"
import { TerminalRegistry } from "./integrations/terminal/TerminalRegistry"
import { openAiCodexOAuthManager } from "./integrations/openai-codex/oauth"
import { McpServerManager } from "./services/mcp/McpServerManager"
import { CodeIndexManager } from "./services/code-index/manager"
import { startCliSettingsMirror } from "./core/config/cliSettingsMirror"
import { SETTINGS_PATH } from "./core/config/profilesFile"
import { disposeLanguageParsers } from "./services/tree-sitter/languageParser"
import { registerRooDirectoryWatchers } from "./services/roo-config/watcher"
import { configureLogger, logger, setDebugLogging } from "./utils/logging"
import { perfCounters } from "./utils/perfCounters"
import { initialAllowedCommands } from "./core/auto-approval/sanitizeCommandList"
import { migrateFromRooCline } from "./utils/migrateFromRooCline"
import { loadLearnedImageLimits } from "./core/images/imageLimits"
import { autoImportSettings } from "./utils/autoImportSettings"
import { API } from "./extension/api"
import { setupRemoteControlBridge } from "./extension/bridge"
import { startCloudInBackground } from "./extension/cloudStartup"
import { activateCloudAuthOnly } from "./extension/cloudAuthOnly"

import {
	handleUri,
	registerCommands,
	replaceOrphanedTabs,
	registerCodeActions,
	registerStatusBarItem,
	registerTerminalActions,
	CodeActionProvider,
} from "./activate"
import { changeLanguage } from "./i18n"

/**
 * Built using https://github.com/microsoft/vscode-webview-ui-toolkit
 *
 * Inspired by:
 *  - https://github.com/microsoft/vscode-webview-ui-toolkit-samples/tree/main/default/weather-webview
 *  - https://github.com/microsoft/vscode-webview-ui-toolkit-samples/tree/main/frameworks/hello-world-react-cra
 */

let outputChannel: vscode.OutputChannel
let extensionContext: vscode.ExtensionContext
let cloudService: CloudService | undefined

let authStateChangedHandler: ((data: { state: AuthState; previousState: AuthState }) => Promise<void>) | undefined
let settingsUpdatedHandler: (() => void) | undefined
let userInfoHandler: ((data: { userInfo: CloudUserInfo }) => Promise<void>) | undefined

/**
 * Check if we should auto-open the Roo Code sidebar after switching to a worktree.
 * This is called during extension activation to handle the worktree auto-open flow.
 */
async function checkWorktreeAutoOpen(
	context: vscode.ExtensionContext,
	outputChannel: vscode.OutputChannel,
): Promise<void> {
	try {
		const worktreeAutoOpenPath = context.globalState.get<string>("worktreeAutoOpenPath")
		if (!worktreeAutoOpenPath) {
			return
		}

		const workspaceFolders = vscode.workspace.workspaceFolders
		if (!workspaceFolders || workspaceFolders.length === 0) {
			return
		}

		const currentPath = workspaceFolders[0].uri.fsPath

		// Normalize paths for comparison
		const normalizePath = (p: string) => p.replace(/\/+$/, "").replace(/\\+/g, "/").toLowerCase()

		// Check if current workspace matches the worktree path
		if (normalizePath(currentPath) === normalizePath(worktreeAutoOpenPath)) {
			// Clear the state first to prevent re-triggering
			await context.globalState.update("worktreeAutoOpenPath", undefined)

			logger.info(`[Worktree] Auto-opening Tumble Code sidebar for worktree: ${worktreeAutoOpenPath}`)

			// Open the Tumble Code sidebar with a slight delay to ensure UI is ready
			setTimeout(async () => {
				try {
					await vscode.commands.executeCommand(`${Package.name}.plusButtonClicked`)
				} catch (error) {
					logger.error(
						`[Worktree] Error auto-opening sidebar: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}, 500)
		}
	} catch (error) {
		logger.error(
			`[Worktree] Error checking worktree auto-open: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
}

// This method is called when your extension is activated.
// Your extension is activated the very first time the command is executed.
export async function activate(context: vscode.ExtensionContext) {
	extensionContext = context
	outputChannel = vscode.window.createOutputChannel(Package.outputChannel)
	context.subscriptions.push(outputChannel)
	const isDebugSettingOn = () => vscode.workspace.getConfiguration(Package.name).get<boolean>("debug", false) === true
	const cliRuntime = readCliRuntimeEnv(process.env)
	// Before anything below can log (settings migrations run during activation).
	configureLogger({
		appendLine: (line) => outputChannel.appendLine(line),
		// A development host keeps a console copy for the debugger. The CLI mutes the
		// console except console.error, which it writes to its debug log file, so it
		// gets errors only and its terminal UI stays clean.
		consoleLevel:
			context.extensionMode === vscode.ExtensionMode.Development
				? "debug"
				: cliRuntime.isCliRuntime || cliRuntime.codexAuthOnly || cliRuntime.cloudAuthOnly
					? "error"
					: undefined,
		debug: isDebugSettingOn(),
	})
	logger.info(`${Package.name} extension activated - ${JSON.stringify(Package)}`)

	// The debug setting turns on debug log lines and the [perf] counters.
	const syncDebugSetting = () => {
		const enabled = isDebugSettingOn()
		setDebugLogging(enabled)
		perfCounters.setEnabled(enabled)
	}
	syncDebugSetting()
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(`${Package.name}.debug`)) {
				syncDebugSetting()
			}
		}),
	)

	// Provider-auth commands need the bundled OAuth implementation and the same
	// SecretStorage as normal CLI runs, but not full extension activation (cloud,
	// telemetry, indexing, webview, or terminal setup).
	if (cliRuntime.codexAuthOnly) {
		openAiCodexOAuthManager.initialize(context)
		return {
			getOpenAiCodexOAuthManager: () => openAiCodexOAuthManager,
		}
	}

	// Initialize network proxy configuration early, before any network requests.
	// When proxyUrl is configured, all HTTP/HTTPS traffic will be routed through it.
	// Only applied in debug mode (F5).
	await initializeNetworkProxy(context)

	// Sync cloud URL overrides from VS Code settings into the @tumble-code/cloud package.
	// This must happen before any cloud service initialization so that the
	// configurable API/provider/clerk URLs take effect.
	syncCloudUrls()
	registerCloudUrlsSubscription(context)

	// `tumble auth cloud` signs in on the same SecretStorage as a normal CLI run
	// and needs only the cloud service (awaited here, not started in the
	// background), with the cloud URLs synced just above.
	if (cliRuntime.cloudAuthOnly) {
		const cloudAuth = await activateCloudAuthOnly(context, (...args: unknown[]) => logger.info(...args))
		return { getCloudAuth: () => cloudAuth }
	}

	// Set extension path for custom tool registry to find bundled esbuild
	customToolRegistry.setExtensionPath(context.extensionPath)

	// One-shot import of settings from a previous Roo Code installation, if present.
	// Idempotent: flagged in globalState after running so it won't re-prompt.
	// Run in the background -- the prompt awaits the user's button click, and if we
	// awaited here the rest of activate() (including registerCommands) would block
	// until the user responds, leaving every `roo-cline.*` command unregistered.
	void migrateFromRooCline(context).catch((error) => {
		const message = error instanceof Error ? error.message : String(error)
		logger.error(`[migrate-from-roo-code] background failure: ${message}`)
	})

	// Initialize telemetry service. Its only client is the cloud one, registered once
	// CloudService has started, and it sends only while signed in to the cloud.
	TelemetryService.createInstance()

	// The cloud package logs through this function.
	const cloudLogger = (...args: unknown[]) => logger.info(...args)

	// Initialize i18n for internationalization support.
	changeLanguage(context.globalState.get("language") ?? formatLanguage(vscode.env.language))

	// Initialize terminal shell execution handlers.
	TerminalRegistry.initialize()

	// Initialize OpenAI Codex OAuth manager for ChatGPT subscription-based access.
	openAiCodexOAuthManager.initialize(context)

	// Get default commands from the user's configuration (never a workspace's).
	const defaultCommands = initialAllowedCommands(
		vscode.workspace.getConfiguration(Package.name).inspect<string[]>("allowedCommands"),
	)

	// Initialize global state if not already set.
	if (!context.globalState.get("allowedCommands")) {
		context.globalState.update("allowedCommands", defaultCommands)
	}

	const contextProxy = await ContextProxy.getInstance(context)
	await loadLearnedImageLimits(context.globalStorageUri.fsPath)

	// The CLI runs the same engine: it gets the editor's settings through its settings file.
	if (!cliRuntime.isCliRuntime) {
		context.subscriptions.push(startCliSettingsMirror(context, contextProxy, SETTINGS_PATH))
	}

	// Initialize the native memory system's path module. The config accessor
	// reads through to the live ContextProxy state so memory settings stay
	// fresh without re-initialization. Memory paths are resolved per-cwd at
	// use time; this just wires the storage root + settings source.
	initMemoryPaths(context.globalStorageUri.fsPath, () => ({
		autoMemoryEnabled: contextProxy.getValue("autoMemoryEnabled"),
		autoMemoryDirectory: contextProxy.getValue("autoMemoryDirectory"),
		autoDreamEnabled: contextProxy.getValue("autoDreamEnabled"),
		autoDreamMinHours: contextProxy.getValue("autoDreamMinHours"),
		autoDreamMinSessions: contextProxy.getValue("autoDreamMinSessions"),
		memoryRecallEnabled: contextProxy.getValue("memoryRecallEnabled"),
		autoMemoryShareWithClaudeCode: contextProxy.getValue("autoMemoryShareWithClaudeCode"),
	}))

	// One code index manager per workspace folder, created and initialized in the background (never
	// blocking activation). initialize() applies the enablement gates itself (feature enabled and
	// configured, folder enabled), so this is the whole start-up path for a folder, at activation and
	// for a folder added later. Managers created lazily elsewhere (tools, commands) are covered by
	// disposeAll() on deactivate; a removed folder's manager (watchers included) is disposed at once.
	const startCodeIndexForFolder = (folder: vscode.WorkspaceFolder) => {
		const manager = CodeIndexManager.getInstance(context, folder.uri.fsPath)

		void manager?.initialize(contextProxy).catch((error) => {
			const message = error instanceof Error ? error.message : String(error)
			logger.error(
				`[CodeIndexManager] Error during background CodeIndexManager configuration/indexing for ${folder.uri.fsPath}: ${message}`,
			)
		})
	}

	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		startCodeIndexForFolder(folder)
	}

	context.subscriptions.push(
		{ dispose: () => CodeIndexManager.disposeAll() },
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			for (const folder of event.removed) {
				CodeIndexManager.disposeInstance(folder.uri.fsPath)
			}
			for (const folder of event.added) {
				startCodeIndexForFolder(folder)
			}
		}),
	)

	// Initialize the provider *before* the cloud service.
	const provider = new ClineProvider(context, outputChannel, "sidebar", contextProxy)

	// Initialize cloud service.
	// Every open panel shows the cloud account and the cloud settings (the task
	// sync switch among them), so every panel gets the push, not only the
	// visible one: with the sidebar and an editor tab open, the other panel kept
	// the old value.
	const postStateListener = () => panelRegistry.postStateToAllWebviewsWithoutClineMessages()

	// Every payload for the cloud is redacted with these values (provider keys of all profiles).
	const cloudSecretValues = new CloudSecretValues(contextProxy, provider.providerSettingsManager)
	context.subscriptions.push(
		cloudSecretValues,
		context.secrets.onDidChange(() => void cloudSecretValues.refresh()),
	)

	authStateChangedHandler = async () => {
		postStateListener()
	}

	settingsUpdatedHandler = async () => {
		postStateListener()
	}

	userInfoHandler = async ({ userInfo }: { userInfo: CloudUserInfo }) => {
		postStateListener()
	}

	// Start the cloud service in the background (P9). Activation used to await
	// it here, before the webview and the commands were registered, so a slow
	// start (the OS keyring read in the auth service) delayed every command.
	// A broken cloud backend (bad URL, corrupted credentials, Authentik down)
	// must NEVER take down the whole extension either: every failure below is
	// logged and activation continues in local-only mode.
	const cloudStart = startCloudInBackground(
		async () => {
			try {
				await cloudSecretValues.refresh()
				cloudService = await CloudService.createInstance(context, cloudSecretValues.get, cloudLogger, {
					"auth-state-changed": authStateChangedHandler,
					"settings-updated": settingsUpdatedHandler,
					"user-info": userInfoHandler,
				})

				// Telemetry registration fails softly - a broken telemetry client must
				// not disable the rest of the cloud layer (pre-existing semantics).
				try {
					if (cloudService.telemetryClient) {
						TelemetryService.instance.register(cloudService.telemetryClient)
					}
				} catch (error) {
					logger.error(
						`[CloudService] Failed to register TelemetryClient: ${error instanceof Error ? error.message : String(error)}`,
					)
				}

				// Add to subscriptions for proper cleanup on deactivate.
				context.subscriptions.push(cloudService)
			} catch (error) {
				cloudService = undefined
				logger.error(
					`[CloudService] initialization failed - continuing in local-only mode: ${error instanceof Error ? error.message : String(error)}`,
				)
			}

			// Trigger initial cloud profile sync now that CloudService is ready.
			// Safe to call even when cloudService is undefined - the provider internally
			// guards with CloudService.hasInstance().
			try {
				await provider.initializeCloudProfileSyncWhenReady()
			} catch (error) {
				logger.error(
					`[CloudService] Failed to initialize cloud profile sync: ${error instanceof Error ? error.message : String(error)}`,
				)
			}

			// The sidebar may have been shown while the cloud was starting, with
			// signed-out cloud facts: push the real ones.
			await postStateListener()
		},
		(message) => logger.info(message),
	)

	// Finish initializing the provider.
	TelemetryService.instance.setProvider(provider)

	// A project worked on only in Claude Code (shared memory dir) never ends a
	// Tumble task, so each folder also gets its dream at start-up. The dream
	// applies its own gates (enabled, hours since the last one, sessions, lock).
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		void provider.backgroundTaskRunner
			.startAutoDream({
				cwd: folder.uri.fsPath,
				isMainAgent: true,
				foreground: () => contextProxy.getProviderSettings(),
			})
			.catch((error) => {
				logger.error(
					`[memory] autoDream at start-up failed for ${folder.uri.fsPath}: ${error instanceof Error ? error.message : String(error)}`,
				)
			})
	}

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(ClineProvider.sideBarId, provider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
	)

	registerCommands({ context, outputChannel, provider })
	registerStatusBarItem(context)
	replaceOrphanedTabs({ context, outputChannel }).catch((error) =>
		logger.error(
			`Failed to replace an orphaned editor tab: ${error instanceof Error ? error.message : String(error)}`,
		),
	)

	// Check for worktree auto-open path (set when switching to a worktree)
	await checkWorktreeAutoOpen(context, outputChannel)

	// Auto-import configuration if specified in settings.
	try {
		await autoImportSettings({
			providerSettingsManager: provider.providerSettingsManager,
			contextProxy: provider.contextProxy,
			customModesManager: provider.customModesManager,
		})
	} catch (error) {
		logger.error(`[AutoImport] Error during auto-import: ${error instanceof Error ? error.message : String(error)}`)
	}

	/**
	 * We use the text document content provider API to show the left side for diff
	 * view by creating a virtual document for the original content. This makes it
	 * readonly so users know to edit the right side if they want to keep their changes.
	 *
	 * This API allows you to create readonly documents in VSCode from arbitrary
	 * sources, and works by claiming an uri-scheme for which your provider then
	 * returns text contents. The scheme must be provided when registering a
	 * provider and cannot change afterwards.
	 *
	 * Note how the provider doesn't create uris for virtual documents - its role
	 * is to provide contents given such an uri. In return, content providers are
	 * wired into the open document logic so that providers are always considered.
	 *
	 * https://code.visualstudio.com/api/extension-guides/virtual-documents
	 */
	const diffContentProvider = new (class implements vscode.TextDocumentContentProvider {
		provideTextDocumentContent(uri: vscode.Uri): string {
			return Buffer.from(uri.query, "base64").toString("utf-8")
		}
	})()

	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(DIFF_VIEW_URI_SCHEME, diffContentProvider),
	)

	context.subscriptions.push(vscode.window.registerUriHandler({ handleUri }))

	// Register code actions provider.
	context.subscriptions.push(
		vscode.languages.registerCodeActionsProvider({ pattern: "**/*" }, new CodeActionProvider(), {
			providedCodeActionKinds: CodeActionProvider.providedCodeActionKinds,
		}),
	)

	registerCodeActions(context)
	registerTerminalActions(context)

	// Drop cached .roo directory lookups (subfolder rules, slash commands) when they change on disk.
	context.subscriptions.push(...registerRooDirectoryWatchers())

	// Allows other extensions to activate once Roo is ready.
	vscode.commands.executeCommand(`${Package.name}.activationCompleted`)

	// Watch the core files and automatically reload the extension host.
	if (process.env.NODE_ENV === "development") {
		const watchPaths = [
			{ path: context.extensionPath, pattern: "**/*.ts" },
			{ path: path.join(context.extensionPath, "../packages/types"), pattern: "**/*.ts" },
			{ path: path.join(context.extensionPath, "../packages/telemetry"), pattern: "**/*.ts" },
			{ path: path.join(context.extensionPath, "node_modules/@tumble-code/cloud"), pattern: "**/*" },
		]

		logger.info(
			`♻️♻️♻️ Core auto-reloading: Watching for changes in ${watchPaths.map(({ path }) => path).join(", ")}`,
		)

		// Create a debounced reload function to prevent excessive reloads
		let reloadTimeout: NodeJS.Timeout | undefined
		const DEBOUNCE_DELAY = 1_000

		const debouncedReload = (uri: vscode.Uri) => {
			if (reloadTimeout) {
				clearTimeout(reloadTimeout)
			}

			logger.info(`♻️ ${uri.fsPath} changed; scheduling reload...`)

			reloadTimeout = setTimeout(() => {
				logger.info(`♻️ Reloading host after debounce delay...`)
				vscode.commands.executeCommand("workbench.action.reloadWindow")
			}, DEBOUNCE_DELAY)
		}

		watchPaths.forEach(({ path: watchPath, pattern }) => {
			const relPattern = new vscode.RelativePattern(vscode.Uri.file(watchPath), pattern)
			const watcher = vscode.workspace.createFileSystemWatcher(relPattern, false, false, false)

			// Listen to all change types to ensure symlinked file updates trigger reloads.
			watcher.onDidChange(debouncedReload)
			watcher.onDidCreate(debouncedReload)
			watcher.onDidDelete(debouncedReload)

			context.subscriptions.push(watcher)
		})

		// Clean up the timeout on deactivation
		context.subscriptions.push({
			dispose: () => {
				if (reloadTimeout) {
					clearTimeout(reloadTimeout)
				}
			},
		})
	}

	// Implements the `TumbleCodeAPI` interface that other extensions call. Its debug
	// logging stays off: it used to switch on only together with the external IPC
	// socket, which has been removed.
	const api = new API(outputChannel, provider)

	// Wire the opt-in live remote-control bridge (extension ↔ backend ↔ browser).
	// It follows the cloud session, so it is set up once the cloud start has
	// settled (the start never rejects; a failed start leaves it idle).
	void cloudStart.then(() => {
		try {
			setupRemoteControlBridge({
				context,
				api,
				provider,
				log: (message: string) => logger.info(message),
			})
		} catch (error) {
			logger.error(
				`[bridge] Failed to set up remote control bridge: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	})

	return api
}

// This method is called when your extension is deactivated.
export async function deactivate() {
	logger.info(`${Package.name} extension deactivated`)

	// Coalesced chat-message writes of streaming tasks (CORE-R7 step 4).
	try {
		await flushPendingClineMessageSaves()
	} catch (error) {
		logger.error(`Failed to write pending task messages: ${error instanceof Error ? error.message : String(error)}`)
	}

	if (cloudService && CloudService.hasInstance()) {
		try {
			if (authStateChangedHandler) {
				CloudService.instance.off("auth-state-changed", authStateChangedHandler)
			}

			if (settingsUpdatedHandler) {
				CloudService.instance.off("settings-updated", settingsUpdatedHandler)
			}

			if (userInfoHandler) {
				CloudService.instance.off("user-info", userInfoHandler)
			}

			logger.info("CloudService event handlers cleaned up")
		} catch (error) {
			logger.error(
				`Failed to clean up CloudService event handlers: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	await McpServerManager.cleanup()
	TelemetryService.instance.shutdown()
	Terminal.setTerminalProfile(undefined)
	TerminalRegistry.cleanup()
	// Cached tree-sitter parsers and queries live in WASM memory the GC never frees.
	disposeLanguageParsers()
}
