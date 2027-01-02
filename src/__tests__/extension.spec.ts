// npx vitest run __tests__/extension.spec.ts

import * as path from "path"
import type * as vscode from "vscode"
import type { AuthState } from "@tumble-code/types"

vi.mock("vscode", () => ({
	window: {
		createOutputChannel: vi.fn().mockReturnValue({
			appendLine: vi.fn(),
		}),
		registerWebviewViewProvider: vi.fn(),
		registerUriHandler: vi.fn(),
		tabGroups: {
			onDidChangeTabs: vi.fn(),
		},
		onDidChangeActiveTextEditor: vi.fn(),
	},
	workspace: {
		registerTextDocumentContentProvider: vi.fn(),
		getConfiguration: vi.fn().mockReturnValue({
			// String settings (e.g. the self-hosted cloud URL overrides read by syncCloudUrls)
			// must return undefined rather than [] so callers can safely call .trim().
			get: vi.fn((key?: string) => (key === "cloudApiUrl" || key === "clerkBaseUrl" ? undefined : [])),
			inspect: vi.fn(() => undefined),
		}),
		onDidChangeConfiguration: vi.fn().mockReturnValue({ dispose: vi.fn() }),
		createFileSystemWatcher: vi.fn().mockReturnValue({
			onDidCreate: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			onDidDelete: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			dispose: vi.fn(),
		}),
		onDidChangeWorkspaceFolders: vi.fn(),
	},
	languages: {
		registerCodeActionsProvider: vi.fn(),
	},
	commands: {
		executeCommand: vi.fn(),
	},
	env: {
		language: "en",
	},
	ExtensionMode: {
		Production: 1,
	},
}))

// A developer's src/.env must not leak into these tests.
vi.mock("fs", () => ({
	existsSync: vi.fn().mockReturnValue(false),
}))

const mockCloudServiceInstance = {
	off: vi.fn(),
	on: vi.fn(),
	getUserInfo: vi.fn().mockReturnValue(null),
	isTaskSyncEnabled: vi.fn().mockReturnValue(false),
	authService: {
		getSessionToken: vi.fn().mockReturnValue("test-session-token"),
	},
}

vi.mock("@tumble-code/cloud", () => ({
	CloudService: {
		createInstance: vi.fn().mockResolvedValue(mockCloudServiceInstance),
		hasInstance: vi.fn().mockReturnValue(true),
		get instance() {
			return mockCloudServiceInstance
		},
	},
	getTumbleCodeApiUrl: vi.fn().mockReturnValue("http://localhost:8080"),
	setTumbleCodeApiUrl: vi.fn(),
	setClerkBaseUrl: vi.fn(),
}))

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		hasInstance: vi.fn().mockReturnValue(true),
		createInstance: vi.fn().mockReturnValue({
			register: vi.fn(),
			setProvider: vi.fn(),
			shutdown: vi.fn(),
		}),
		get instance() {
			return {
				register: vi.fn(),
				setProvider: vi.fn(),
				shutdown: vi.fn(),
			}
		},
	},
}))

vi.mock("../utils/outputChannelLogger", () => ({
	createOutputChannelLogger: vi.fn().mockReturnValue(vi.fn()),
	createDualLogger: vi.fn().mockReturnValue(vi.fn()),
}))

vi.mock("../shared/package", () => ({
	Package: {
		name: "test-extension",
		outputChannel: "Test Output",
		version: "1.0.0",
	},
}))

vi.mock("@tumble-code/types", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tumble-code/types")>()),
	formatLanguage: vi.fn().mockReturnValue("en"),
}))

// The mirror writes ~/.roo/settings.json: never from a test.
vi.mock("../core/config/cliSettingsMirror", () => ({
	startCliSettingsMirror: vi.fn(() => ({ dispose: vi.fn() })),
}))

vi.mock("../core/config/ContextProxy", () => ({
	ContextProxy: {
		getInstance: vi.fn().mockResolvedValue({
			getValue: vi.fn(),
			setValue: vi.fn(),
			getValues: vi.fn().mockReturnValue({}),
			getProviderSettings: vi.fn().mockReturnValue({}),
		}),
	},
}))

vi.mock("../integrations/editor/DiffViewProvider", () => ({
	DIFF_VIEW_URI_SCHEME: "test-diff-scheme",
}))

vi.mock("../integrations/terminal/TerminalRegistry", () => ({
	TerminalRegistry: {
		initialize: vi.fn(),
		cleanup: vi.fn(),
	},
}))

vi.mock("../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		cleanup: vi.fn().mockResolvedValue(undefined),
		getInstance: vi.fn().mockResolvedValue(null),
	},
}))

vi.mock("../services/code-index/manager", () => ({
	CodeIndexManager: {
		getInstance: vi.fn().mockReturnValue(null),
		disposeInstance: vi.fn(),
		disposeAll: vi.fn(),
	},
}))

vi.mock("../services/tree-sitter/languageParser", () => ({
	disposeLanguageParsers: vi.fn(),
}))

vi.mock("../core/images/imageLimits", () => ({
	loadLearnedImageLimits: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../utils/autoImportSettings", () => ({
	autoImportSettings: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../extension/api", () => ({
	API: vi.fn().mockImplementation(function () {
		return {}
	}),
}))

vi.mock("../activate", () => ({
	handleUri: vi.fn(),
	registerCommands: vi.fn(),
	replaceOrphanedTabs: vi.fn().mockResolvedValue(undefined),
	registerCodeActions: vi.fn(),
	registerStatusBarItem: vi.fn(),
	registerTerminalActions: vi.fn(),
	CodeActionProvider: vi.fn().mockImplementation(function () {
		return {
			providedCodeActionKinds: [],
		}
	}),
}))

vi.mock("../i18n", () => ({
	changeLanguage: vi.fn(),
	t: vi.fn((key) => key),
}))

// Mock ClineProvider
const mockInstance = vi.hoisted(() => ({
	resolveWebviewView: vi.fn(),
	postMessageToWebview: vi.fn(),
	postStateToWebview: vi.fn(),
	postStateToWebviewWithoutClineMessages: vi.fn(),
	onDidChangeMcpServers: vi.fn(() => ({ dispose: vi.fn() })),
	getMcpHub: vi.fn().mockReturnValue(undefined),
	getState: vi.fn().mockResolvedValue({}),
	initializeCloudProfileSyncWhenReady: vi.fn().mockResolvedValue(undefined),
	providerSettingsManager: { listProfileSettings: vi.fn().mockResolvedValue([]) },
	contextProxy: { getGlobalState: vi.fn() },
	customModesManager: {},
	upsertProviderProfile: vi.fn().mockResolvedValue(undefined),
	backgroundTaskRunner: { startAutoDream: vi.fn().mockResolvedValue(undefined) },
}))

vi.mock("../core/webview/ClineProvider", async () => ({
	ClineProvider: Object.assign(
		vi.fn().mockImplementation(function () {
			return mockInstance
		}),
		{ sideBarId: "tumble-code-sidebar" },
	),
}))

vi.mock("../core/webview/panelRegistry", () => ({
	panelRegistry: {
		// Every open panel gets the cloud state push (one panel here).
		postStateToAllWebviewsWithoutClineMessages: vi.fn(() => mockInstance.postStateToWebviewWithoutClineMessages()),
	},
}))

// Mock modelCache to prevent network requests during module loading
const mockGetModels = vi.fn().mockResolvedValue([])
const mockRefreshModels = vi.fn().mockResolvedValue({})
vi.mock("../api/providers/fetchers/modelCache", () => ({
	flushModels: vi.fn(),
	getModels: mockGetModels,
	refreshModels: mockRefreshModels,
}))

describe("extension.ts", () => {
	let mockContext: vscode.ExtensionContext
	let authStateChangedHandler:
		((data: { state: AuthState; previousState: AuthState }) => void | Promise<void>) | undefined

	// Every test re-imports the whole extension module graph after
	// vi.resetModules(). The first import also transforms that graph (about
	// 1.2 s alone against 0.1 s for the later tests), and under a full
	// parallel run that one-off cost exceeded the 20 s test timeout on
	// whichever test happened to run first. Paying it here, with its own
	// budget, keeps each test's timeout about the test.
	beforeAll(async () => {
		await import("../extension")
	}, 120_000)

	beforeEach(() => {
		vi.clearAllMocks()

		mockContext = {
			extensionPath: "/test/path",
			globalState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn(),
			},
			globalStorageUri: { fsPath: "/test/storage" },
			storageUri: { fsPath: "/test/storage" },
			secrets: { onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }) },
			subscriptions: [],
		} as unknown as vscode.ExtensionContext

		authStateChangedHandler = undefined
	})

	test("does not fetch provider model catalogs during activation", async () => {
		vi.resetModules()
		vi.clearAllMocks()

		const { activate } = await import("../extension")
		await activate(mockContext)

		expect(mockGetModels).not.toHaveBeenCalled()
		expect(mockRefreshModels).not.toHaveBeenCalled()
	})

	test("continues activation in local-only mode when CloudService.createInstance rejects", async () => {
		vi.resetModules()
		vi.clearAllMocks()

		// CloudService.createInstance rejects — simulate bad backend URL or
		// corrupted credentials. activate() must NOT throw; it must log the
		// degradation and continue so the rest of the extension works.
		const cloud = await import("@tumble-code/cloud")
		vi.mocked(cloud.CloudService.createInstance).mockRejectedValueOnce(
			new Error("ECONNREFUSED — backend unreachable"),
		)

		const { activate } = await import("../extension")

		// Must resolve — not throw. activate() returns an API object or undefined;
		// the point is it resolves, so we only check it doesn't reject.
		await expect(activate(mockContext)).resolves.toBeDefined()

		// The degradation line must have been logged to the output channel. The
		// cloud starts in the background (P9), so the line may come after
		// activate() has resolved.
		const vscode = await import("vscode")
		const channel = (vscode.window as any).createOutputChannel()
		await vi.waitFor(() => {
			const lines = (channel.appendLine as any).mock.calls.map((c: any[]) => c[0]) as string[]
			expect(
				lines.some((l) => l.includes("[CloudService] initialization failed") && l.includes("local-only mode")),
			).toBe(true)
		})
	})

	// P9: activation used to await CloudService.createInstance (and the cloud
	// profile sync after it) before it registered the sidebar webview and every
	// command, so a slow cloud start (the OS keyring read in WebAuthService)
	// left all `tumble-code.*` commands missing for as long as it took.
	describe("activation does not wait for the cloud", () => {
		/** Resolves to "activated" or, if activate() is still pending after `ms`, "still waiting". */
		async function raceActivation(activation: Promise<unknown>, ms = 1_000) {
			let timer: ReturnType<typeof setTimeout> | undefined
			const waiting = new Promise<string>((resolve) => {
				timer = setTimeout(() => resolve("still waiting"), ms)
			})
			try {
				return await Promise.race([activation.then(() => "activated"), waiting])
			} finally {
				clearTimeout(timer)
			}
		}

		test("registers the commands and the sidebar webview while the cloud is still starting", async () => {
			vi.resetModules()
			vi.clearAllMocks()

			const cloud = await import("@tumble-code/cloud")
			vi.mocked(cloud.CloudService.createInstance).mockReturnValueOnce(new Promise(() => {}))

			const vscodeMock = (await import("vscode")) as any
			const { registerCommands } = await import("../activate")
			const { activate } = await import("../extension")

			expect(await raceActivation(activate(mockContext))).toBe("activated")

			expect(cloud.CloudService.createInstance).toHaveBeenCalledTimes(1)
			expect(registerCommands).toHaveBeenCalledTimes(1)
			expect(vscodeMock.window.registerWebviewViewProvider).toHaveBeenCalledWith(
				"tumble-code-sidebar",
				expect.anything(),
				expect.anything(),
			)
			expect(vscodeMock.commands.executeCommand).toHaveBeenCalledWith("test-extension.activationCompleted")
		})

		test("wires profile sync, state push, cleanup and the bridge once a late cloud start finishes", async () => {
			vi.resetModules()
			vi.clearAllMocks()

			const cloud = await import("@tumble-code/cloud")
			let finishCloudStart: (instance: unknown) => void = () => {}
			vi.mocked(cloud.CloudService.createInstance).mockReturnValueOnce(
				new Promise((resolve) => {
					finishCloudStart = resolve as (instance: unknown) => void
				}) as any,
			)

			const provider = mockInstance
			const { activate } = await import("../extension")

			expect(await raceActivation(activate(mockContext))).toBe("activated")

			// Nothing that needs a started cloud has run yet.
			expect(provider.initializeCloudProfileSyncWhenReady).not.toHaveBeenCalled()
			expect(mockContext.subscriptions).not.toContain(mockCloudServiceInstance)
			expect(mockCloudServiceInstance.on).not.toHaveBeenCalled()

			finishCloudStart(mockCloudServiceInstance)

			await vi.waitFor(() => {
				expect(provider.initializeCloudProfileSyncWhenReady).toHaveBeenCalledTimes(1)
				// The webview may already show signed-out cloud facts: push fresh ones.
				expect(provider.postStateToWebviewWithoutClineMessages).toHaveBeenCalled()
				expect(mockContext.subscriptions).toContain(mockCloudServiceInstance)
				// The remote-control bridge follows the cloud session.
				expect(mockCloudServiceInstance.on).toHaveBeenCalledWith("auth-state-changed", expect.any(Function))
			})
		})
	})

	test("starts the cloud with the stored secret values of every profile, read again when a secret changes", async () => {
		vi.resetModules()
		vi.clearAllMocks()

		const cloud = await import("@tumble-code/cloud")
		const { activate } = await import("../extension")
		mockInstance.providerSettingsManager.listProfileSettings.mockResolvedValue([
			{ openAiApiKey: "free-form-key-7f3a9c" },
		])

		await activate(mockContext)
		await vi.waitFor(() => expect(cloud.CloudService.createInstance).toHaveBeenCalledTimes(1))
		const secretValues = vi.mocked(cloud.CloudService.createInstance).mock.calls[0]![1]
		expect(secretValues()).toEqual(["free-form-key-7f3a9c", "test-session-token"])

		mockInstance.providerSettingsManager.listProfileSettings.mockResolvedValue([{ apiKey: "sk-TEST-LEAK-123" }])
		for (const [listener] of vi.mocked(mockContext.secrets.onDidChange).mock.calls) {
			listener({ key: "roo_cline_config_api_config" })
		}
		await vi.waitFor(() => expect(secretValues()).toEqual(["sk-TEST-LEAK-123", "test-session-token"]))
	})

	// `tumble auth cloud` activates with ROO_CLI_CLOUD_AUTH_ONLY=1: the cloud
	// URLs are synced first (the auth service keys its credentials by them),
	// the cloud service is awaited, and nothing else of the extension starts.
	test("cloud-auth-only activation starts only the cloud service, after syncing the cloud URLs", async () => {
		vi.resetModules()
		vi.clearAllMocks()
		vi.stubEnv("ROO_CLI_CLOUD_AUTH_ONLY", "1")

		try {
			const vscodeMock = (await import("vscode")) as any
			const cloud = await import("@tumble-code/cloud")
			const { TelemetryService } = await import("@tumble-code/telemetry")
			const { registerCommands } = await import("../activate")
			const { ClineProvider } = await import("../core/webview/ClineProvider")
			const { activate } = await import("../extension")

			const api = (await activate(mockContext)) as { getCloudAuth?: () => { getStatus(): unknown } }

			expect(typeof api.getCloudAuth).toBe("function")
			expect(cloud.setTumbleCodeApiUrl).toHaveBeenCalledTimes(1)
			expect(cloud.CloudService.createInstance).toHaveBeenCalledTimes(1)
			expect(vi.mocked(cloud.setTumbleCodeApiUrl).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(cloud.CloudService.createInstance).mock.invocationCallOrder[0],
			)
			expect(TelemetryService.createInstance).not.toHaveBeenCalled()
			expect(registerCommands).not.toHaveBeenCalled()
			expect(ClineProvider).not.toHaveBeenCalled()
			expect(vscodeMock.window.registerWebviewViewProvider).not.toHaveBeenCalled()
		} finally {
			vi.unstubAllEnvs()
		}
	})

	test.each([
		["", 1],
		["1", 0],
	])(
		"mirrors the settings into the shared settings file unless it runs inside the CLI (ROO_CLI_RUNTIME=%j)",
		async (runtime, starts) => {
			vi.resetModules()
			vi.clearAllMocks()
			vi.stubEnv("ROO_CLI_RUNTIME", runtime)

			try {
				const { startCliSettingsMirror } = await import("../core/config/cliSettingsMirror")
				const { SETTINGS_PATH } = await import("../core/config/profilesFile")
				const { activate } = await import("../extension")

				await activate(mockContext)

				const paths = vi.mocked(startCliSettingsMirror).mock.calls.map(([, , settingsPath]) => settingsPath)
				expect(paths).toEqual(Array(starts).fill(SETTINGS_PATH))
			} finally {
				vi.unstubAllEnvs()
			}
		},
	)

	test("deactivate releases the cached tree-sitter parsers", async () => {
		vi.resetModules()
		vi.clearAllMocks()

		const { activate, deactivate } = await import("../extension")
		const { disposeLanguageParsers } = await import("../services/tree-sitter/languageParser")
		await activate(mockContext)

		await deactivate()

		expect(disposeLanguageParsers).toHaveBeenCalledTimes(1)
	})

	describe("code-index managers per workspace folder", () => {
		const initialFolder = { uri: { fsPath: path.resolve("/ws/initial") }, name: "initial", index: 0 }
		const addedFolder = { uri: { fsPath: path.resolve("/ws/added") }, name: "added", index: 1 }

		async function activateWithFolders() {
			vi.resetModules()
			vi.clearAllMocks()

			const vscodeMock = (await import("vscode")) as any
			vscodeMock.workspace.workspaceFolders = [initialFolder]
			vi.mocked(vscodeMock.workspace.onDidChangeWorkspaceFolders).mockReturnValue({ dispose: vi.fn() })

			const { CodeIndexManager } = await import("../services/code-index/manager")
			const managers = new Map<
				string,
				{ initialize: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }
			>()
			vi.mocked(CodeIndexManager.getInstance).mockImplementation(((_ctx: unknown, fsPath: string) => {
				if (!managers.has(fsPath)) {
					managers.set(fsPath, {
						initialize: vi.fn().mockResolvedValue({ requiresRestart: false }),
						dispose: vi.fn(),
					})
				}
				return managers.get(fsPath)
			}) as any)

			const { ContextProxy } = await import("../core/config/ContextProxy")
			const { activate } = await import("../extension")
			await activate(mockContext)

			const contextProxy = await vi.mocked(ContextProxy.getInstance).mock.results[0].value
			const [listener] = vi.mocked(vscodeMock.workspace.onDidChangeWorkspaceFolders).mock.calls[0] as [
				(e: { added: unknown[]; removed: unknown[] }) => void,
			]
			return { vscodeMock, CodeIndexManager, managers, contextProxy, listener }
		}

		test("a folder added after activation gets its manager initialized like the initial folders", async () => {
			const { vscodeMock, CodeIndexManager, managers, contextProxy, listener } = await activateWithFolders()

			// Activation path: the initial folder's manager is created and initialized eagerly.
			expect(managers.get(initialFolder.uri.fsPath)?.initialize).toHaveBeenCalledWith(contextProxy)

			vscodeMock.workspace.workspaceFolders = [initialFolder, addedFolder]
			listener({ added: [addedFolder], removed: [] })

			// Before the fix the added folder only got a manager lazily, never initialized, so its
			// index never started and codebase_search stayed hidden for tasks in that folder.
			expect(CodeIndexManager.getInstance).toHaveBeenCalledWith(mockContext, addedFolder.uri.fsPath)
			const added = managers.get(addedFolder.uri.fsPath)
			expect(added?.initialize).toHaveBeenCalledTimes(1)
			expect(added?.initialize).toHaveBeenCalledWith(contextProxy)
		})

		test("each folder open at start-up gets its dream, on the profile current when the dream asks", async () => {
			const { contextProxy } = await activateWithFolders()

			const calls = mockInstance.backgroundTaskRunner.startAutoDream.mock.calls.map((c) => c[0])
			expect(calls.map((c) => [c.cwd, c.isMainAgent, c.taskId])).toEqual([
				[initialFolder.uri.fsPath, true, undefined],
			])
			vi.mocked(contextProxy.getProviderSettings).mockReturnValue({ apiProvider: "openai" })
			expect(calls[0].foreground()).toEqual({ apiProvider: "openai" })
		})

		test("a folder added and removed in one event is disposed, and a failed initialize is only logged", async () => {
			const { vscodeMock, CodeIndexManager, listener } = await activateWithFolders()
			vi.mocked(CodeIndexManager.getInstance).mockImplementationOnce((() => ({
				initialize: vi.fn().mockRejectedValue(new Error("qdrant down")),
				dispose: vi.fn(),
			})) as any)

			listener({ added: [addedFolder], removed: [initialFolder] })
			await new Promise((resolve) => setImmediate(resolve))

			expect(CodeIndexManager.disposeInstance).toHaveBeenCalledWith(initialFolder.uri.fsPath)
			const channel = vscodeMock.window.createOutputChannel()
			const lines = channel.appendLine.mock.calls.map((c: any[]) => c[0]) as string[]
			expect(lines.some((l) => l.includes("qdrant down") && l.includes(addedFolder.uri.fsPath))).toBe(true)
		})
	})
})
