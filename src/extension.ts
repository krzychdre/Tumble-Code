import * as vscode from "vscode"
import * as path from "path"

import { loadOptionalEnvFile } from "./utils/fs"

// Development-only .env next to the extension; production builds do not ship one.
loadOptionalEnvFile(path.join(__dirname, "..", ".env"))

import { readCliRuntimeEnv, formatLanguage } from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import "./utils/path" // Necessary to have access to String.prototype.toPosix.
import { initializeNetworkProxy } from "./utils/networkProxy"

import { Package } from "./shared/package"
import { syncCloudUrls, registerCloudUrlsSubscription } from "./activate/cloud-urls"
import { bootstrapLogging } from "./activate/bootstrapLogging"
import { bootstrapCodeIndex } from "./activate/bootstrapCodeIndex"
import { bootstrapCloud } from "./activate/bootstrapCloud"
import { bootstrapDevReload } from "./activate/bootstrapDevReload"
import { ContextProxy } from "./core/config/ContextProxy"
import { initMemoryPaths } from "./core/memory/paths"
import { ClineProvider } from "./core/webview/ClineProvider"
import { panelRegistry } from "./core/webview/panelRegistry"
import { flushPendingClineMessageSaves } from "./core/task/TaskMessageLog"
import { terminateFitImagePool } from "./core/images/fitImagePool"
import { terminateCountTokensPool } from "./utils/countTokens"
import { DIFF_VIEW_URI_SCHEME } from "./integrations/editor/DiffViewProvider"
import { Terminal } from "./integrations/terminal/Terminal"
import { TerminalRegistry } from "./integrations/terminal/TerminalRegistry"
import { openAiCodexOAuthManager } from "./integrations/openai-codex/oauth"
import { McpServerManager } from "./services/mcp/McpServerManager"
import { startCliSettingsMirror } from "./core/config/cliSettingsMirror"
import { SETTINGS_PATH } from "./core/config/profilesFile"
import { disposeLanguageParsers } from "./services/tree-sitter/languageParser"
import { registerRooDirectoryWatchers } from "./services/roo-config/watcher"
import { logger } from "./utils/logging"
import { initialAllowedCommands } from "./core/auto-approval/sanitizeCommandList"
import { migrateFromRooCline } from "./utils/migrateFromRooCline"
import { loadLearnedImageLimits } from "./core/images/imageLimits"
import { autoImportSettings } from "./utils/autoImportSettings"
import { API } from "./extension/api"
import { setupRemoteControlBridge } from "./extension/bridge"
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

let cleanupCloudHandlers: (() => void) | undefined
let worktreeAutoOpenTimer: NodeJS.Timeout | undefined

/**
 * Check if we should auto-open the Roo Code sidebar after switching to a worktree.
 * This is called during extension activation to handle the worktree auto-open flow.
 */
async function checkWorktreeAutoOpen(context: vscode.ExtensionContext): Promise<void> {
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
			if (worktreeAutoOpenTimer) {
				clearTimeout(worktreeAutoOpenTimer)
			}
			worktreeAutoOpenTimer = setTimeout(async () => {
				worktreeAutoOpenTimer = undefined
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
	const cliRuntime = readCliRuntimeEnv(process.env)
	const outputChannel = bootstrapLogging(context, cliRuntime)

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
		await context.globalState.update("allowedCommands", defaultCommands)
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

	bootstrapCodeIndex(context, contextProxy)

	// Initialize the provider *before* the cloud service.
	const provider = new ClineProvider(context, outputChannel, "sidebar", contextProxy)

	// Initialize cloud service.
	// Every open panel shows the cloud account and the cloud settings (the task
	// sync switch among them), so every panel gets the push, not only the
	// visible one: with the sidebar and an editor tab open, the other panel kept
	// the old value.
	const postStateListener = () => panelRegistry.postStateToAllWebviewsWithoutClineMessages()
	const cloud = bootstrapCloud({ context, contextProxy, provider, postStateListener })
	cleanupCloudHandlers = cloud.cleanupHandlers
	const { cloudStart } = cloud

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
	await checkWorktreeAutoOpen(context)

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
	void Promise.resolve(vscode.commands.executeCommand(`${Package.name}.activationCompleted`)).catch((error) => {
		logger.debug(
			`Failed to execute ${Package.name}.activationCompleted: ${error instanceof Error ? error.message : String(error)}`,
		)
	})

	bootstrapDevReload(context)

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

	cleanupCloudHandlers?.()
	cleanupCloudHandlers = undefined
	if (worktreeAutoOpenTimer) {
		clearTimeout(worktreeAutoOpenTimer)
		worktreeAutoOpenTimer = undefined
	}

	await McpServerManager.cleanup()
	try {
		await terminateFitImagePool()
	} catch (error) {
		logger.error(
			`Failed to terminate fitImage worker pool: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
	try {
		await terminateCountTokensPool()
	} catch (error) {
		logger.error(
			`Failed to terminate countTokens worker pool: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
	if (TelemetryService.hasInstance()) {
		await TelemetryService.instance.shutdown()
	}
	Terminal.setTerminalProfile(undefined)
	TerminalRegistry.cleanup()
	// Cached tree-sitter parsers and queries live in WASM memory the GC never frees.
	disposeLanguageParsers()
}
