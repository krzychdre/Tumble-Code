// pnpm --filter @tumble-code/cli test src/agent/__tests__/extension-host.test.ts

import { EventEmitter } from "events"
import fs from "fs"
import os from "os"
import path from "path"

import {
	CLI_RUNTIME_ENV,
	CLI_RUNTIME_GLOBAL_SLOTS,
	clearCliRuntimeGlobals,
	type ExtensionMessage,
	type WebviewMessage,
} from "@tumble-code/types"

import { DEFAULT_FLAGS } from "@/types/index.js"
import { getPermissionSettings } from "@/lib/utils/permissions.js"
import { VERSION } from "@/lib/utils/version.js"
import { getSettingsPath, loadSettings } from "@/lib/storage/index.js"
import { loadFakeAiProviderSettings } from "@/lib/utils/fake-ai-module.js"

import { type ExtensionHostOptions, ExtensionHost } from "../extension-host.js"
import { ExtensionClient } from "../extension-client.js"
import { AgentLoopState } from "../agent-state.js"

vi.mock("@tumble-code/vscode-shim", () => ({
	createVSCodeAPI: vi.fn(() => ({
		context: { extensionPath: "/test/extension" },
	})),
	setRuntimeConfig: vi.fn(),
	setRuntimeConfigValues: vi.fn(),
}))

vi.mock("@tumble-code/types", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tumble-code/types")>()
	return { ...actual, clearCliRuntimeGlobals: vi.fn(actual.clearCliRuntimeGlobals) }
})

vi.mock("@/lib/storage/index.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/storage/index.js")>()),
	createEphemeralStorageDir: vi.fn(() => Promise.resolve("/tmp/roo-cli-test-ephemeral")),
	loadSettings: vi.fn(),
}))

vi.mock("@/lib/utils/fake-ai-module.js", () => ({ loadFakeAiProviderSettings: vi.fn() }))

/**
 * Create a test ExtensionHost with default options.
 */
function createTestHost({ mode = "code", ...options }: Partial<ExtensionHostOptions> = {}): ExtensionHost {
	return new ExtensionHost({
		mode,
		workspacePath: "/test/workspace",
		extensionPath: "/test/extension",
		ephemeral: false,
		debug: false,
		...options,
	})
}

// Type for accessing private members
type PrivateHost = Record<string, unknown>

/**
 * Helper to access private members for testing
 */
function getPrivate<T>(host: ExtensionHost, key: string): T {
	return (host as unknown as PrivateHost)[key] as T
}

/**
 * Helper to set private members for testing
 */
function setPrivate(host: ExtensionHost, key: string, value: unknown): void {
	;(host as unknown as PrivateHost)[key] = value
}

/**
 * Answers every cliSessionStart and cliSwitchProfile the way the extension
 * does, with `error` as the reply's text, and returns the list those messages
 * are collected in.
 */
function answerSessionStart(host: ExtensionHost, error?: string): WebviewMessage[] {
	const starts: WebviewMessage[] = []
	host.on("webviewMessage", (message: WebviewMessage) => {
		if (message.type === "cliSessionStart" || message.type === "cliSwitchProfile") {
			starts.push(message)
			host.emit("extensionWebviewMessage", { type: "cliSessionStarted", text: error })
		}
	})
	return starts
}

/**
 * Helper to call private methods for testing
 * This uses a more permissive type to avoid TypeScript errors with private methods
 */
function callPrivate<T>(host: ExtensionHost, method: string, ...args: unknown[]): T {
	const fn = (host as unknown as PrivateHost)[method] as ((...a: unknown[]) => T) | undefined
	if (!fn) throw new Error(`Method ${method} not found`)
	return fn.apply(host, args)
}

/**
 * Helper to spy on private methods
 * This uses a more permissive type to avoid TypeScript errors with vi.spyOn on private methods
 */
function spyOnPrivate(host: ExtensionHost, method: string) {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return vi.spyOn(host as any, method)
}

describe("ExtensionHost", () => {
	const initialRooCliRuntimeEnv = process.env.ROO_CLI_RUNTIME
	const initialMcpSettingsPathEnv = process.env.ROO_MCP_SETTINGS_PATH

	const restoreEnv = () => {
		if (initialRooCliRuntimeEnv === undefined) {
			delete process.env.ROO_CLI_RUNTIME
		} else {
			process.env.ROO_CLI_RUNTIME = initialRooCliRuntimeEnv
		}
		if (initialMcpSettingsPathEnv === undefined) {
			delete process.env.ROO_MCP_SETTINGS_PATH
		} else {
			process.env.ROO_MCP_SETTINGS_PATH = initialMcpSettingsPathEnv
		}
	}

	beforeEach(() => {
		vi.resetAllMocks()
		restoreEnv()
		// Clean up globals
		delete (global as Record<string, unknown>).vscode
		delete (global as Record<string, unknown>).__extensionHost
	})

	afterAll(() => {
		restoreEnv()
	})

	describe("activate", () => {
		let extensionDir: string

		beforeEach(() => {
			// A stand-in bundle: it records when it is activated and reports the
			// webview ready, as the real sidebar registration does.
			extensionDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-host-activate-"))
			fs.writeFileSync(
				path.join(extensionDir, "extension.js"),
				[
					"exports.activate = async () => {",
					'\tglobalThis.__hostActivateOrder.push("activate")',
					'\tglobalThis.__lazyVscode = () => require("vscode")',
					"\tglobalThis.__extensionHost.markWebviewReady()",
					"}",
				].join("\n"),
			)
			;(globalThis as Record<string, unknown>).__hostActivateOrder = []
		})

		afterEach(() => {
			fs.rmSync(extensionDir, { recursive: true, force: true })
			delete (globalThis as Record<string, unknown>).__hostActivateOrder
			delete (globalThis as Record<string, unknown>).__lazyVscode
		})

		// The cloud package requires "vscode" only when the user signs in, long
		// after activation; that require failed once the hook was removed.
		it("lets the extension require vscode lazily after activation, until dispose", async () => {
			const shim = await import("@tumble-code/vscode-shim")
			const vscodeApi = { context: {} }
			vi.mocked(shim.createVSCodeAPI).mockReturnValue(vscodeApi as never)
			const host = createTestHost({ extensionPath: extensionDir })
			const lazyVscode = () => ((globalThis as Record<string, unknown>).__lazyVscode as () => unknown)()

			await host.activate()
			expect(lazyVscode()).toBe(vscodeApi)

			await host.dispose()
			expect(lazyVscode).toThrow(/vscode/)
		})

		it("shows and opens the URLs the extension opens, with the cloud port the shim dropped", async () => {
			const shim = await import("@tumble-code/vscode-shim")
			vi.mocked(shim.createVSCodeAPI).mockReturnValue({ context: {} } as never)
			const openExternal = vi.fn(async () => false)
			const host = createTestHost({
				extensionPath: extensionDir,
				cloudApiUrl: "http://127.0.0.1:8000",
				openExternal,
			})
			const shown: string[] = []
			host.on("openExternalUrl", (url: string) => shown.push(url))

			try {
				await host.activate()
				const options = vi.mocked(shim.createVSCodeAPI).mock.calls[0]?.[3]
				const opened = await options?.openExternal?.("http://127.0.0.1/extension/sign-in?state=s1")

				const expected = "http://127.0.0.1:8000/extension/sign-in?state=s1"
				expect(shown).toEqual([expected])
				expect(openExternal).toHaveBeenCalledWith(expected)
				// The URL is on screen, so the extension goes on waiting.
				expect(opened).toBe(true)
			} finally {
				await host.dispose()
			}
		})

		it("applies cloudApiUrl as the tumble-code.cloudApiUrl setting before the extension activates", async () => {
			const shim = await import("@tumble-code/vscode-shim")
			vi.mocked(shim.createVSCodeAPI).mockReturnValue({ context: {} } as never)
			vi.mocked(shim.setRuntimeConfig).mockImplementation(() => {
				;((globalThis as Record<string, unknown>).__hostActivateOrder as string[]).push("setRuntimeConfig")
			})
			const host = createTestHost({ extensionPath: extensionDir, cloudApiUrl: "https://cloud.example.com" })

			try {
				await host.activate()

				expect(shim.setRuntimeConfig).toHaveBeenCalledWith(
					"tumble-code",
					"cloudApiUrl",
					"https://cloud.example.com",
				)
				expect((globalThis as Record<string, unknown>).__hostActivateOrder).toEqual([
					"setRuntimeConfig",
					"activate",
				])
			} finally {
				await host.dispose()
			}
		})

		it("starts the session on the integration suite's scripted model, whatever the override", async () => {
			const shim = await import("@tumble-code/vscode-shim")
			vi.mocked(shim.createVSCodeAPI).mockReturnValue({ context: {} } as never)
			vi.mocked(loadFakeAiProviderSettings).mockResolvedValue({ apiProvider: "fake-ai" })
			const host = createTestHost({ extensionPath: extensionDir, providerOverride: { apiProvider: "anthropic" } })
			const starts = answerSessionStart(host)

			try {
				await host.activate()
				await host.startSession()

				expect(starts).toEqual([
					{ type: "cliSessionStart", text: "code", apiConfiguration: { apiProvider: "fake-ai" } },
				])
			} finally {
				await host.dispose()
			}
		})

		it("sets no cloud URL without cloudApiUrl, so TUMBLE_CODE_API_URL keeps applying", async () => {
			const shim = await import("@tumble-code/vscode-shim")
			vi.mocked(shim.createVSCodeAPI).mockReturnValue({ context: {} } as never)
			const host = createTestHost({ extensionPath: extensionDir })

			try {
				await host.activate()

				expect(shim.setRuntimeConfig).not.toHaveBeenCalled()
			} finally {
				await host.dispose()
			}
		})

		it("rolls back console, module hook, globals, env, and ephemeral storage when activate throws", async () => {
			const originalLog = console.log
			const prevRuntimeEnv = process.env.ROO_CLI_RUNTIME
			const failingDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-host-fail-"))
			fs.writeFileSync(
				path.join(failingDir, "extension.js"),
				'exports.activate = async () => { throw new Error("boom activate") }\n',
			)
			const rmMock = vi.spyOn(fs.promises, "rm").mockResolvedValue(undefined)
			const shim = await import("@tumble-code/vscode-shim")
			vi.mocked(shim.createVSCodeAPI).mockReturnValue({ context: {} } as never)

			const host = createTestHost({ extensionPath: failingDir, ephemeral: true })

			try {
				await expect(host.activate()).rejects.toThrow("Failed to activate extension: boom activate")

				expect(console.log).toBe(originalLog)
				expect(clearCliRuntimeGlobals).toHaveBeenCalled()
				expect(process.env.ROO_CLI_RUNTIME).toBe(prevRuntimeEnv)
				expect(rmMock).toHaveBeenCalledWith("/tmp/roo-cli-test-ephemeral", { recursive: true, force: true })
				expect(getPrivate(getPrivate(host, "vscodeModuleHook"), "restoreFn")).toBeNull()
			} finally {
				rmMock.mockRestore()
				fs.rmSync(failingDir, { recursive: true, force: true })
			}
		})

		it("makes dispose idempotent across concurrent and repeated calls", async () => {
			const deactivate = vi.fn(async () => {})
			const host = createTestHost()
			setPrivate(host, "extensionModule", { activate: async () => {}, deactivate })

			await Promise.all([host.dispose(), host.dispose()])
			await host.dispose()

			expect(deactivate).toHaveBeenCalledTimes(1)
			expect(clearCliRuntimeGlobals).toHaveBeenCalledTimes(1)
		})
	})

	describe("constructor", () => {
		it("should store options correctly", () => {
			const options: ExtensionHostOptions = {
				mode: "code",
				workspacePath: "/my/workspace",
				extensionPath: "/my/extension",
				ephemeral: false,
				debug: false,
			}

			const host = new ExtensionHost(options)

			// Options are stored as-is
			const storedOptions = getPrivate<ExtensionHostOptions>(host, "options")
			expect(storedOptions.mode).toBe(options.mode)
			expect(storedOptions.workspacePath).toBe(options.workspacePath)
			expect(storedOptions.extensionPath).toBe(options.extensionPath)
		})

		it("should be an EventEmitter instance", () => {
			const host = createTestHost()
			expect(host).toBeInstanceOf(EventEmitter)
		})

		it("should initialize with default state values", () => {
			const host = createTestHost()

			expect(getPrivate(host, "isReady")).toBe(false)
			expect(getPrivate(host, "vscode")).toBeNull()
			expect(getPrivate(host, "extensionModule")).toBeNull()
		})

		it("should initialize managers", () => {
			const host = createTestHost()

			// Should have client, outputManager, promptManager, and askDispatcher
			expect(getPrivate(host, "client")).toBeDefined()
			expect(getPrivate(host, "outputManager")).toBeDefined()
			expect(getPrivate(host, "promptManager")).toBeDefined()
			expect(getPrivate(host, "askDispatcher")).toBeDefined()
		})

		// Print mode writes the transcript reader's rows; the TUI (and JSON
		// output) disable output and must leave the reader to their own sink.
		it("attaches the print mode printer to the transcript reader only when output is enabled", () => {
			expect(getPrivate(createTestHost(), "printer")).toBeDefined()
			expect(getPrivate(createTestHost({ disableOutput: true }), "printer")).toBeUndefined()
		})

		it("decouples AskDispatcher from disableOutput via disableAskDispatcher", () => {
			const jsonHost = createTestHost({ disableOutput: true })
			expect(getPrivate(getPrivate(jsonHost, "askDispatcher"), "disabled")).toBe(false)

			const tuiHost = createTestHost({ disableOutput: true, disableAskDispatcher: true })
			expect(getPrivate(getPrivate(tuiHost, "askDispatcher"), "disabled")).toBe(true)

			callPrivate(getPrivate(jsonHost, "consoleSuppressor"), "restore")
			callPrivate(getPrivate(tuiHost, "consoleSuppressor"), "restore")
		})

		it("should mark process as CLI runtime", () => {
			delete process.env.ROO_CLI_RUNTIME
			createTestHost()
			expect(process.env.ROO_CLI_RUNTIME).toBe("1")
		})

		it("should publish the CLI version for the extension's telemetry", () => {
			delete process.env.ROO_CLI_VERSION
			createTestHost()
			expect(process.env.ROO_CLI_VERSION).toBe(VERSION)
		})

		it("should point the core at ~/.roo/mcp.json for global MCP servers by default", () => {
			delete process.env.ROO_MCP_SETTINGS_PATH
			createTestHost()
			expect(process.env.ROO_MCP_SETTINGS_PATH).toBe(path.join(os.homedir(), ".roo", "mcp.json"))
		})

		it("should point the core at the configured global MCP settings file", () => {
			createTestHost({ mcpSettingsPath: "/custom/mcp_settings.json" })
			expect(process.env.ROO_MCP_SETTINGS_PATH).toBe("/custom/mcp_settings.json")
		})

		it("should tell the extension what the terminal UI shows, and nothing for print runs", () => {
			delete process.env.ROO_CLI_DISPLAY
			createTestHost()
			expect(process.env.ROO_CLI_DISPLAY).toBeUndefined()

			createTestHost({ display: "images" })
			expect(process.env.ROO_CLI_DISPLAY).toBe("images")
		})

		/** The settings the host sends the extension once its webview is ready. */
		const sentSettings = (host: ExtensionHost) => {
			const emitSpy = vi.spyOn(host, "emit")
			host.markWebviewReady()
			const call = emitSpy.mock.calls.find(
				(c) => c[0] === "webviewMessage" && (c[1] as WebviewMessage).type === "updateSettings",
			)
			return (call?.[1] as WebviewMessage).updatedSettings!
		}

		it("should set execaShellPath in initialSettings when terminalShell is provided", () => {
			expect(sentSettings(createTestHost({ terminalShell: "/bin/bash" })).execaShellPath).toBe("/bin/bash")
		})

		it("saves the code index after the settings, as the VS Code code index settings do", () => {
			const codeIndexSettings = {
				codebaseIndexEnabled: true,
				codebaseIndexQdrantUrl: "http://localhost:6333",
				codebaseIndexEmbedderProvider: "ollama" as const,
				codebaseIndexEmbedderModelId: "bge-m3",
			}
			const host = createTestHost({ codeIndexSettings })
			const emitSpy = vi.spyOn(host, "emit")
			host.markWebviewReady()

			const sent = emitSpy.mock.calls
				.filter((call) => call[0] === "webviewMessage")
				.map((call) => call[1] as WebviewMessage)
			const types = sent.map((message) => message.type)
			expect(types.indexOf("saveCodeIndexSettingsAtomic")).toBeGreaterThan(types.indexOf("updateSettings"))
			expect(sent.find((message) => message.type === "saveCodeIndexSettingsAtomic")?.codeIndexSettings).toEqual(
				codeIndexSettings,
			)
		})

		it("applies the editor's settings under the run's own and the CLI's permissions", () => {
			const settings = sentSettings(
				createTestHost({
					nonInteractive: true,
					commandExecutionTimeout: 600,
					vscodeSettings: {
						autoCondenseContextPercent: 80,
						commandExecutionTimeout: 1,
						enableCheckpoints: true,
						alwaysAllowExecute: false,
					},
				}),
			)

			expect(settings.autoCondenseContextPercent).toBe(80)
			expect(settings.commandExecutionTimeout).toBe(600)
			expect(settings.enableCheckpoints).toBe(false)
			// "allow" is the bypass tier, so a command runs without approval even
			// though the editor's own alwaysAllowExecute is off.
			expect(settings.autoApprovalMode).toBe("bypass")
			expect(settings.alwaysAllowExecute).toBe(false)
		})
	})

	describe("startSession", () => {
		const override = { apiProvider: "openai" as const, openAiModelId: "GLM-5.3" }

		it.each([
			["the mode's profile", undefined],
			["the override", override],
		])("starts the session in its mode on %s", async (_case, providerOverride) => {
			const host = createTestHost({ mode: "architect", providerOverride })
			host.markWebviewReady()
			const starts = answerSessionStart(host)

			await host.startSession()

			expect(starts).toEqual([{ type: "cliSessionStart", text: "architect", apiConfiguration: providerOverride }])
		})

		it("rejects with the extension's error", async () => {
			const host = createTestHost()
			host.markWebviewReady()
			answerSessionStart(host, "profile main: no such provider")

			await expect(host.startSession()).rejects.toThrow("profile main: no such provider")
		})
	})

	describe("switchProfile (/model)", () => {
		const local = { apiProvider: "openai", openAiApiKey: "sk-local", openAiModelId: "GLM-5.3" }

		beforeEach(() => {
			vi.mocked(loadSettings).mockResolvedValue({ profiles: { current: "main", list: { main: {}, local } } })
		})

		afterEach(() => {
			vi.unstubAllEnvs()
		})

		function startedHost(providerOverride?: ExtensionHostOptions["providerOverride"], error?: string) {
			const host = createTestHost({ providerOverride })
			host.markWebviewReady()
			const sent: WebviewMessage[] = []
			host.on("webviewMessage", (message: WebviewMessage) => sent.push(message))
			answerSessionStart(host, error)
			return { host, sent }
		}

		it("binds the profile to the mode in the settings file, as the VS Code profile menu does", async () => {
			const { host, sent } = startedHost()

			await expect(host.switchProfile("code", "local")).resolves.toEqual({
				profile: { name: "local", settings: local },
				saved: true,
			})
			expect(sent).toEqual([{ type: "cliSwitchProfile", text: "local" }])
		})

		it("rejects with the extension's error instead of reporting the switch", async () => {
			const { host } = startedHost(undefined, "lock failed")

			await expect(host.switchProfile("code", "local")).rejects.toThrow("lock failed")
		})

		it("allows a keyless openai-compatible profile without leaking OPENAI_API_KEY", async () => {
			// Local OpenAI-compatible servers (vLLM, llama.cpp, etc.) may run without a key,
			// and the profile must never inherit the user's OPENAI_API_KEY from the environment.
			vi.stubEnv("OPENAI_API_KEY", "sk-real-openai")
			vi.mocked(loadSettings).mockResolvedValue({
				profiles: {
					current: "main",
					list: { main: {}, keyless: { apiProvider: "openai", openAiModelId: "m" } },
				},
			})
			const { host, sent } = startedHost()

			await expect(host.switchProfile("code", "keyless")).resolves.toEqual({
				profile: { name: "keyless", settings: { apiProvider: "openai", openAiModelId: "m" } },
				saved: true,
			})
			expect(sent).toEqual([{ type: "cliSwitchProfile", text: "keyless" }])
		})

		it("rejects a profile the CLI cannot run before anything changes", async () => {
			vi.stubEnv("ANTHROPIC_API_KEY", "")
			vi.mocked(loadSettings).mockResolvedValue({
				profiles: {
					current: "main",
					list: { main: {}, keyless: { apiProvider: "anthropic" } },
				},
			})
			const { host, sent } = startedHost()

			await expect(host.switchProfile("code", "keyless")).rejects.toThrow(
				`Profile "keyless" has no API key for anthropic. Set apiKey in the profile in ${getSettingsPath()}`,
			)
			expect(sent).toEqual([])
		})

		it("makes the profile, key included, the new override of a session that has one", async () => {
			const { host, sent } = startedHost({ apiProvider: "anthropic" })

			await expect(host.switchProfile("code", "local")).resolves.toMatchObject({ saved: false })
			expect(sent).toEqual([{ type: "cliSessionStart", text: "code", apiConfiguration: local }])
		})

		it("rejects a name the settings file has no profile for", async () => {
			const { host, sent } = startedHost()

			await expect(host.switchProfile("code", "gone")).rejects.toThrow('no profile named "gone"')
			expect(sent).toEqual([])
		})
	})

	describe("webview provider registration", () => {
		it("should register webview provider without throwing", () => {
			const host = createTestHost()
			const mockProvider = { resolveWebviewView: vi.fn() }

			// registerWebviewProvider is now a no-op, just ensure it doesn't throw
			expect(() => {
				host.registerWebviewProvider("test-view", mockProvider)
			}).not.toThrow()
		})

		it("should unregister webview provider without throwing", () => {
			const host = createTestHost()
			const mockProvider = { resolveWebviewView: vi.fn() }

			host.registerWebviewProvider("test-view", mockProvider)

			// unregisterWebviewProvider is now a no-op, just ensure it doesn't throw
			expect(() => {
				host.unregisterWebviewProvider("test-view")
			}).not.toThrow()
		})

		it("should handle unregistering non-existent provider gracefully", () => {
			const host = createTestHost()

			expect(() => {
				host.unregisterWebviewProvider("non-existent")
			}).not.toThrow()
		})
	})

	describe("webview ready state", () => {
		describe("isInInitialSetup", () => {
			it("should return true before webview is ready", () => {
				const host = createTestHost()
				expect(host.isInInitialSetup()).toBe(true)
			})

			it("should return false after markWebviewReady is called", () => {
				const host = createTestHost()
				host.markWebviewReady()
				expect(host.isInInitialSetup()).toBe(false)
			})
		})

		describe("markWebviewReady", () => {
			it("should set isReady to true", () => {
				const host = createTestHost()
				host.markWebviewReady()
				expect(getPrivate(host, "isReady")).toBe(true)
			})

			it("should send webviewDidLaunch message", () => {
				const host = createTestHost()
				const emitSpy = vi.spyOn(host, "emit")

				host.markWebviewReady()

				expect(emitSpy).toHaveBeenCalledWith("webviewMessage", { type: "webviewDidLaunch" })
			})

			it("should send updateSettings message", () => {
				const host = createTestHost()
				const emitSpy = vi.spyOn(host, "emit")

				host.markWebviewReady()

				// Check that updateSettings was called
				const updateSettingsCall = emitSpy.mock.calls.find(
					(call) =>
						call[0] === "webviewMessage" &&
						typeof call[1] === "object" &&
						call[1] !== null &&
						(call[1] as WebviewMessage).type === "updateSettings",
				)
				expect(updateSettingsCall).toBeDefined()
			})

			it("should force terminalShellIntegrationDisabled when terminalShell is provided", () => {
				const host = createTestHost({ terminalShell: "/bin/bash" })
				const emitSpy = vi.spyOn(host, "emit")

				host.markWebviewReady()

				const updateSettingsCall = emitSpy.mock.calls.find(
					(call) =>
						call[0] === "webviewMessage" &&
						typeof call[1] === "object" &&
						call[1] !== null &&
						(call[1] as WebviewMessage).type === "updateSettings",
				)

				expect(updateSettingsCall).toBeDefined()
				const payload = updateSettingsCall?.[1] as WebviewMessage
				expect(payload.type).toBe("updateSettings")
				expect(payload.updatedSettings?.terminalShellIntegrationDisabled).toBe(true)
			})

			// DEF-C25: the CLI must not carry its own default for the shell
			// integration timeout or sound, so the host's decided defaults
			// (30,000 ms, sound off) apply. Checkpoints stay off in the CLI on
			// purpose: that is a CLI override, not a competing default.
			it("leaves the shell integration timeout and sound to the host defaults", () => {
				const host = createTestHost()
				const emitSpy = vi.spyOn(host, "emit")

				host.markWebviewReady()

				const updateSettingsCall = emitSpy.mock.calls.find(
					(call) =>
						call[0] === "webviewMessage" &&
						typeof call[1] === "object" &&
						call[1] !== null &&
						(call[1] as WebviewMessage).type === "updateSettings",
				)
				const settings = (updateSettingsCall?.[1] as WebviewMessage).updatedSettings ?? {}

				expect(settings).not.toHaveProperty("terminalShellIntegrationTimeout")
				expect(settings).not.toHaveProperty("soundEnabled")
				expect(settings.enableCheckpoints).toBe(false)
			})
		})
	})

	describe("sendToExtension", () => {
		it("should throw error when extension not ready", () => {
			const host = createTestHost()
			const message: WebviewMessage = { type: "requestModes" }

			expect(() => {
				host.sendToExtension(message)
			}).toThrow("You cannot send messages to the extension before it is ready")
		})

		it("should emit webviewMessage event when webview is ready", () => {
			const host = createTestHost()
			const emitSpy = vi.spyOn(host, "emit")
			const message: WebviewMessage = { type: "requestModes" }

			host.markWebviewReady()
			emitSpy.mockClear() // Clear the markWebviewReady calls
			host.sendToExtension(message)

			expect(emitSpy).toHaveBeenCalledWith("webviewMessage", message)
		})

		it("should not throw when webview is ready", () => {
			const host = createTestHost()

			host.markWebviewReady()

			expect(() => {
				host.sendToExtension({ type: "requestModes" })
			}).not.toThrow()
		})
	})

	describe("message handling via client", () => {
		it("should forward extension messages to the client", () => {
			const host = createTestHost()
			const client = getPrivate(host, "client") as ExtensionClient

			// Simulate extension message.
			host.emit("extensionWebviewMessage", {
				type: "state",
				state: { clineMessages: [] },
			} as unknown as ExtensionMessage)

			// Message listener is set up in activate(), which we can't easily call in unit tests.
			// But we can verify the client exists and has the handleMessage method.
			expect(typeof client.handleMessage).toBe("function")
		})

		// The extension can post while it activates, before activate() adds the
		// client's own listener; the TUI used to listen from before activate and
		// saw those messages, so the transcript reader has to as well.
		it("feeds the transcript reader from construction on, before activate", () => {
			const host = createTestHost()
			const applied: string[] = []

			host.client.transcript.attach({
				view: () => ({ messages: [], isLoading: false, isResumingTask: false, currentTodos: [] }),
				nonInteractive: () => false,
				apply: (effects) => applied.push(...effects.map((effect) => effect.type)),
			})

			host.emit("extensionWebviewMessage", { type: "state", state: { mode: "architect" } } as ExtensionMessage)

			expect(applied).toEqual(["setCurrentMode"])
		})
	})

	describe("MCP failure notice (print mode)", () => {
		const failed = {
			name: "broken",
			config: "{}",
			status: "disconnected",
			source: "project",
			error: "spawn x ENOENT",
		}

		it("prints a failed server once on stderr", () => {
			const host = createTestHost()
			const outputError = vi.spyOn(getPrivate<{ outputError: () => void }>(host, "outputManager"), "outputError")

			callPrivate(host, "reportMcpFailures", { type: "mcpServers", mcpServers: [failed] })
			callPrivate(host, "reportMcpFailures", { type: "state", state: { mcpServers: [failed] } })

			expect(outputError).toHaveBeenCalledTimes(1)
			expect(outputError).toHaveBeenCalledWith(
				"[mcp]",
				'server "broken" (project) failed to start: spawn x ENOENT',
			)
		})

		it("ignores messages without a server list and servers that are fine", () => {
			const host = createTestHost()
			const outputError = vi.spyOn(getPrivate<{ outputError: () => void }>(host, "outputManager"), "outputError")

			callPrivate(host, "reportMcpFailures", { type: "state", state: { storageErrorMessage: "x" } })
			callPrivate(host, "reportMcpFailures", {
				type: "mcpServers",
				mcpServers: [
					{ ...failed, status: "connected" },
					{ ...failed, name: "off", disabled: true },
				],
			})

			expect(outputError).not.toHaveBeenCalled()
		})
	})

	describe("quiet mode", () => {
		describe("enable", () => {
			it("should suppress console when the host is created", () => {
				// Capture the real console.log before any host is created
				const originalLog = console.log

				const host = createTestHost()

				// Console should be modified (suppressed) by the constructor
				expect(console.log).not.toBe(originalLog)

				// Restore for other tests
				callPrivate(getPrivate(host, "consoleSuppressor"), "restore")
				expect(console.log).toBe(originalLog)
			})

			it("should redirect console.error away from the terminal when suppressing", () => {
				// Capture the real console.error before any suppression
				const originalError = console.error

				const host = createTestHost()

				// Raw stacks printed via console.error corrupt the TUI
				// transcript — they must go to the file debug log instead.
				expect(console.error).not.toBe(originalError)
				// The redirect must not throw, including on Error arguments.
				expect(() => console.error("API error:", new Error("boom"))).not.toThrow()

				callPrivate(getPrivate(host, "consoleSuppressor"), "restore")
				expect(console.error).toBe(originalError)
			})
		})

		describe("restore", () => {
			it("should restore original console methods when suppressed", () => {
				// Capture the real console.log before any host is created
				const originalLog = console.log

				const host = createTestHost()

				callPrivate(getPrivate(host, "consoleSuppressor"), "restore")

				expect(console.log).toBe(originalLog)
			})

			it("should detach the warning listener on restore and dispose", async () => {
				const initialCount = process.listenerCount("warning")

				const host = createTestHost()
				expect(process.listenerCount("warning")).toBe(initialCount + 1)

				callPrivate(getPrivate(host, "consoleSuppressor"), "restore")
				expect(process.listenerCount("warning")).toBe(initialCount)

				// Calling dispose() after re-enabling quiet mode must also detach.
				callPrivate(getPrivate(host, "consoleSuppressor"), "enable")
				expect(process.listenerCount("warning")).toBe(initialCount + 1)

				await host.dispose()
				expect(process.listenerCount("warning")).toBe(initialCount)
			})

			it("should handle case where console was not suppressed", () => {
				const host = createTestHost()
				callPrivate(getPrivate(host, "consoleSuppressor"), "restore")

				expect(() => {
					callPrivate(getPrivate(host, "consoleSuppressor"), "restore")
				}).not.toThrow()
			})
		})
	})

	describe("dispose", () => {
		let host: ExtensionHost

		beforeEach(() => {
			host = createTestHost()
		})

		it("should remove message listener", async () => {
			const listener = vi.fn()
			setPrivate(host, "messageListener", listener)
			host.on("extensionWebviewMessage", listener)

			await host.dispose()

			expect(getPrivate(host, "messageListener")).toBeNull()
		})

		it("should call extension deactivate if available", async () => {
			const deactivateMock = vi.fn()
			setPrivate(host, "extensionModule", {
				deactivate: deactivateMock,
			})

			await host.dispose()

			expect(deactivateMock).toHaveBeenCalled()
		})

		it("should clear vscode reference", async () => {
			setPrivate(host, "vscode", { context: {} })

			await host.dispose()

			expect(getPrivate(host, "vscode")).toBeNull()
		})

		it("should clear extensionModule reference", async () => {
			setPrivate(host, "extensionModule", {})

			await host.dispose()

			expect(getPrivate(host, "extensionModule")).toBeNull()
		})

		it("should delete global vscode", async () => {
			;(global as Record<string, unknown>).vscode = {}

			await host.dispose()

			expect((global as Record<string, unknown>).vscode).toBeUndefined()
		})

		it("should delete global __extensionHost", async () => {
			;(global as Record<string, unknown>).__extensionHost = {}

			await host.dispose()

			expect((global as Record<string, unknown>).__extensionHost).toBeUndefined()
		})

		it("clears the global slots through the typed runtime contract", async () => {
			const globals = global as Record<string, unknown>
			globals[CLI_RUNTIME_GLOBAL_SLOTS.vscode] = {}
			globals[CLI_RUNTIME_GLOBAL_SLOTS.extensionHost] = {}

			await host.dispose()

			expect(clearCliRuntimeGlobals).toHaveBeenCalled()
			expect(globals[CLI_RUNTIME_GLOBAL_SLOTS.vscode]).toBeUndefined()
			expect(globals[CLI_RUNTIME_GLOBAL_SLOTS.extensionHost]).toBeUndefined()
		})

		it("marks the process with the contract's runtime variable", () => {
			expect(process.env[CLI_RUNTIME_ENV.runtime]).toBe("1")
		})

		it("should restore console via consoleSuppressor", async () => {
			const restoreConsoleSpy = spyOnPrivate(getPrivate(host, "consoleSuppressor"), "restore")

			await host.dispose()

			expect(restoreConsoleSpy).toHaveBeenCalled()
		})

		it("should clear ROO_CLI_RUNTIME on dispose when it was previously unset", async () => {
			delete process.env.ROO_CLI_RUNTIME
			host = createTestHost()
			expect(process.env.ROO_CLI_RUNTIME).toBe("1")

			await host.dispose()

			expect(process.env.ROO_CLI_RUNTIME).toBeUndefined()
		})

		it("should restore prior ROO_CLI_RUNTIME value on dispose", async () => {
			process.env.ROO_CLI_RUNTIME = "preexisting-value"
			host = createTestHost()
			expect(process.env.ROO_CLI_RUNTIME).toBe("1")

			await host.dispose()

			expect(process.env.ROO_CLI_RUNTIME).toBe("preexisting-value")
		})

		it("should restore ROO_MCP_SETTINGS_PATH on dispose", async () => {
			delete process.env.ROO_MCP_SETTINGS_PATH
			host = createTestHost({ mcpSettingsPath: "/custom/mcp.json" })
			expect(process.env.ROO_MCP_SETTINGS_PATH).toBe("/custom/mcp.json")

			await host.dispose()

			expect(process.env.ROO_MCP_SETTINGS_PATH).toBeUndefined()
		})
	})

	describe("runTask", () => {
		it("should send newTask message when called", async () => {
			const host = createTestHost()
			host.markWebviewReady()

			const emitSpy = vi.spyOn(host, "emit")
			const client = getPrivate(host, "client") as ExtensionClient

			// Start the task (will hang waiting for completion)
			const taskPromise = host.runTask("test prompt")

			// Emit completion to resolve the promise via the client's emitter
			const taskCompletedEvent = {
				success: true,
				stateInfo: {
					state: AgentLoopState.IDLE,
					isWaitingForInput: false,
					isRunning: false,
					isStreaming: false,
				},
			}
			setTimeout(() => client.getEmitter().emit("taskCompleted", taskCompletedEvent), 10)

			await taskPromise

			expect(emitSpy).toHaveBeenCalledWith("webviewMessage", { type: "newTask", text: "test prompt" })
		})

		it("should include taskId when provided", async () => {
			const host = createTestHost()
			host.markWebviewReady()

			const emitSpy = vi.spyOn(host, "emit")
			const client = getPrivate(host, "client") as ExtensionClient

			const taskPromise = host.runTask("test prompt", "task-123")

			const taskCompletedEvent = {
				success: true,
				stateInfo: {
					state: AgentLoopState.IDLE,
					isWaitingForInput: false,
					isRunning: false,
					isStreaming: false,
				},
			}
			setTimeout(() => client.getEmitter().emit("taskCompleted", taskCompletedEvent), 10)

			await taskPromise

			expect(emitSpy).toHaveBeenCalledWith("webviewMessage", {
				type: "newTask",
				text: "test prompt",
				taskId: "task-123",
			})
		})

		it("should resolve when taskCompleted is emitted on client", async () => {
			const host = createTestHost()
			host.markWebviewReady()

			const client = getPrivate(host, "client") as ExtensionClient
			const taskPromise = host.runTask("test prompt")

			// Emit completion after a short delay via the client's emitter
			const taskCompletedEvent = {
				success: true,
				stateInfo: {
					state: AgentLoopState.IDLE,
					isWaitingForInput: false,
					isRunning: false,
					isStreaming: false,
				},
			}
			setTimeout(() => client.getEmitter().emit("taskCompleted", taskCompletedEvent), 10)

			await expect(taskPromise).resolves.toBeUndefined()
		})

		it("should send showTaskWithId for resumeTask and resolve on completion", async () => {
			const host = createTestHost()
			host.markWebviewReady()

			const emitSpy = vi.spyOn(host, "emit")
			const client = getPrivate(host, "client") as ExtensionClient

			const taskPromise = host.resumeTask("task-abc")

			const taskCompletedEvent = {
				success: true,
				stateInfo: {
					state: AgentLoopState.IDLE,
					isWaitingForInput: false,
					isRunning: false,
					isStreaming: false,
				},
			}
			setTimeout(() => client.getEmitter().emit("taskCompleted", taskCompletedEvent), 10)

			await taskPromise

			expect(emitSpy).toHaveBeenCalledWith("webviewMessage", { type: "showTaskWithId", text: "task-abc" })
		})
	})

	// Print and JSON mode (not the TUI) with auto-approval on: the core asks
	// api_req_failed only for errors a retry cannot fix (401, 403, 404), and
	// nobody is there to answer. The run must fail (exit code 1 through
	// run.ts) instead of waiting forever.
	describe("api_req_failed in an unattended run", () => {
		const waitingEvent = (text: string) => ({
			ask: "api_req_failed" as const,
			stateInfo: {
				state: AgentLoopState.IDLE,
				isWaitingForInput: true,
				isRunning: false,
				isStreaming: false,
			},
			message: { ts: 9, type: "ask" as const, ask: "api_req_failed" as const, text, partial: false },
		})

		it("rejects runTask with the provider's error when unattended is set", async () => {
			const host = createTestHost({ unattended: true })
			host.markWebviewReady()
			const client = getPrivate(host, "client") as ExtensionClient

			const taskPromise = host.runTask("test prompt")
			setTimeout(() => client.getEmitter().emit("waitingForInput", waitingEvent("401 Incorrect API key")), 10)

			await expect(taskPromise).rejects.toThrow("API request failed: 401 Incorrect API key")
		}, 5000)

		// Print mode with --exit-on-error: the run fails through runTask (run.ts
		// disposes the host and exits 1), not through an exit in the dispatcher.
		it("rejects runTask with --exit-on-error in print mode, without exiting on its own", async () => {
			const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
			const host = createTestHost({ exitOnError: true })
			host.markWebviewReady()
			const client = getPrivate(host, "client") as ExtensionClient

			const taskPromise = host.runTask("test prompt")
			setTimeout(() => client.getEmitter().emit("waitingForInput", waitingEvent("500 Internal Server Error")), 10)

			await expect(taskPromise).rejects.toThrow("API request failed: 500 Internal Server Error")
			expect(exit).not.toHaveBeenCalled()
			exit.mockRestore()
		}, 5000)

		it("keeps waiting when the option is off (the TUI answers the ask itself)", async () => {
			const host = createTestHost()
			host.markWebviewReady()
			const client = getPrivate(host, "client") as ExtensionClient

			const taskPromise = host.runTask("test prompt")
			setTimeout(() => client.getEmitter().emit("waitingForInput", waitingEvent("401 Incorrect API key")), 10)
			setTimeout(
				() =>
					client.getEmitter().emit("taskCompleted", {
						success: true,
						stateInfo: {
							state: AgentLoopState.IDLE,
							isWaitingForInput: false,
							isRunning: false,
							isStreaming: false,
						},
					}),
				30,
			)

			await expect(taskPromise).resolves.toBeUndefined()
		})
	})

	// A failed ask handler never answers the ask, and waitingForInput fires
	// only on the transition into waiting; the run must fail (runTask
	// rejects, run.ts exits 1) instead of waiting forever.
	describe("a failed ask handler fails the run", () => {
		it("rejects runTask with the handler's error", async () => {
			const host = createTestHost()
			host.markWebviewReady()
			const client = getPrivate(host, "client") as ExtensionClient
			setPrivate(host, "askDispatcher", {
				handleAsk: () => Promise.reject(new Error("ask handler exploded")),
			})

			const taskPromise = host.runTask("test prompt")
			setTimeout(
				() =>
					client.getEmitter().emit("waitingForInput", {
						ask: "command",
						stateInfo: {
							state: AgentLoopState.IDLE,
							isWaitingForInput: true,
							isRunning: false,
							isStreaming: false,
						},
						message: { ts: 9, type: "ask", ask: "command", text: "ls", partial: false },
					}),
				10,
			)

			await expect(taskPromise).rejects.toThrow("ask handler exploded")
		}, 5000)
	})

	describe("taskStartError handling", () => {
		it("rejects runTask when the extension emits taskStartError", async () => {
			const host = createTestHost()
			host.markWebviewReady()
			host.on("webviewMessage", (msg: WebviewMessage) => {
				if (msg.type === "newTask") {
					host.emit("extensionWebviewMessage", {
						type: "taskStartError",
						text: msg.taskId,
						error: "invalid task configuration",
					} as ExtensionMessage)
				}
			})

			await expect(host.runTask("test prompt", "t-1")).rejects.toThrow("invalid task configuration")
		})

		it("rejects resumeTask when the extension emits taskStartError", async () => {
			const host = createTestHost()
			host.markWebviewReady()
			host.on("webviewMessage", (msg: WebviewMessage) => {
				if (msg.type === "showTaskWithId") {
					host.emit("extensionWebviewMessage", {
						type: "taskStartError",
						text: msg.text,
						error: "Task not found",
					} as ExtensionMessage)
				}
			})

			await expect(host.resumeTask("missing-id")).rejects.toThrow("Task not found")
		})
	})

	// --exit-on-error reads the client's delivery stream (D11 step 3): a
	// retry backoff fails the run even when another message arrives in the
	// same push, and an old backoff in a resumed task's history does not.
	describe("--exit-on-error on api_req_retry_delayed", () => {
		const push = (...messages: object[]) =>
			({ type: "state", state: { clineMessages: messages } }) as unknown as ExtensionMessage
		const retry = (ts: number) => ({
			ts,
			type: "say",
			say: "api_req_retry_delayed",
			text: "429 Too Many Requests\nRetrying in 5 seconds",
		})
		const text = (ts: number, value: string) => ({ ts, type: "say", say: "text", text: value })

		it("rejects on a backoff that is not the last message of its push", async () => {
			const host = createTestHost({ exitOnError: true })
			host.markWebviewReady()

			const taskPromise = host.runTask("test prompt")
			host.client.handleMessage(push(text(1, "test prompt"), retry(2), text(3, "later")))

			await expect(taskPromise).rejects.toThrow("429 Too Many Requests")
		}, 5000)

		// Without --exit-on-error an unattended print run keeps the core's
		// retries, but only as many as a background task gets.
		it("fails an unattended run at the 7th failed attempt", async () => {
			const host = createTestHost({ unattended: true })
			host.markWebviewReady()
			const started = { ts: 2, type: "say", say: "api_req_started", text: "{}" }
			const refused = (ts: number) => ({ ...retry(ts), text: "Connection error.\n<retry_timer>5</retry_timer>" })
			const retries = [3, 4, 5, 6, 7, 8].map(refused)
			let settled = false

			const taskPromise = host.runTask("test prompt")
			void taskPromise.catch(() => {}).finally(() => (settled = true))
			host.client.handleMessage(push(text(1, "test prompt"), started, ...retries))
			await Promise.resolve()
			expect(settled).toBe(false)

			host.client.handleMessage(push(text(1, "test prompt"), started, ...retries, refused(9)))
			await expect(taskPromise).rejects.toThrow("API request failed after 7 attempts: Connection error.")
		}, 5000)

		it("ignores a backoff in a resumed task's history", async () => {
			const host = createTestHost({ exitOnError: true })
			host.markWebviewReady()

			const taskPromise = host.resumeTask("task-abc")
			host.client.handleMessage(push(text(1, "old prompt"), retry(2)))
			host.client.handleMessage(
				push(text(1, "old prompt"), retry(2), { ts: 3, type: "ask", ask: "resume_task", partial: false }),
			)
			host.client.getEmitter().emit("taskCompleted", {
				success: true,
				stateInfo: {
					state: AgentLoopState.IDLE,
					isWaitingForInput: false,
					isRunning: false,
					isStreaming: false,
				},
			})

			await expect(taskPromise).resolves.toBeUndefined()
		})
	})

	describe("initial settings", () => {
		it("should set mode from options", () => {
			const host = createTestHost({ mode: "architect" })

			const initialSettings = getPrivate<Record<string, unknown>>(host, "initialSettings")
			expect(initialSettings.mode).toBe("architect")
		})

		it("should use default consecutiveMistakeLimit when not provided", () => {
			const host = createTestHost()

			const initialSettings = getPrivate<Record<string, unknown>>(host, "initialSettings")
			expect(initialSettings.consecutiveMistakeLimit).toBe(DEFAULT_FLAGS.consecutiveMistakeLimit)
		})

		it("should set consecutiveMistakeLimit from options", () => {
			const host = createTestHost({ consecutiveMistakeLimit: 8 })

			const initialSettings = getPrivate<Record<string, unknown>>(host, "initialSettings")
			expect(initialSettings.consecutiveMistakeLimit).toBe(8)
		})

		it("should use the default commandExecutionTimeout when not provided", () => {
			const host = createTestHost()

			const initialSettings = getPrivate<Record<string, unknown>>(host, "initialSettings")
			expect(initialSettings.commandExecutionTimeout).toBe(DEFAULT_FLAGS.commandExecutionTimeout)
		})

		it("should set commandExecutionTimeout from options, including 0 for no limit", () => {
			const longHost = createTestHost({ commandExecutionTimeout: 1800 })
			const unlimitedHost = createTestHost({ commandExecutionTimeout: 0 })

			expect(getPrivate<Record<string, unknown>>(longHost, "initialSettings").commandExecutionTimeout).toBe(1800)
			expect(getPrivate<Record<string, unknown>>(unlimitedHost, "initialSettings").commandExecutionTimeout).toBe(
				0,
			)
		})

		it("passes maxParallelSubagents as parallelTasksMaxConcurrency, and leaves it out when unset", () => {
			const host = createTestHost({ maxParallelSubagents: 6 })
			const defaultHost = createTestHost()

			expect(getPrivate<Record<string, unknown>>(host, "initialSettings").parallelTasksMaxConcurrency).toBe(6)
			expect(getPrivate<Record<string, unknown>>(defaultHost, "initialSettings")).not.toHaveProperty(
				"parallelTasksMaxConcurrency",
			)
		})

		it("should enable auto-approval in non-interactive mode", () => {
			const host = createTestHost({ nonInteractive: true })

			const initialSettings = getPrivate<Record<string, unknown>>(host, "initialSettings")
			expect(initialSettings).toMatchObject(getPermissionSettings("allow"))
		})

		it("should disable auto-approval in interactive mode", () => {
			const host = createTestHost({ nonInteractive: false })

			const initialSettings = getPrivate<Record<string, unknown>>(host, "initialSettings")
			expect(initialSettings).toMatchObject(getPermissionSettings("ask"))
		})
	})

	describe("ephemeral mode", () => {
		it("should store ephemeral option correctly", () => {
			const host = createTestHost({ ephemeral: true })

			const options = getPrivate<ExtensionHostOptions>(host, "options")
			expect(options.ephemeral).toBe(true)
		})

		it("should default ephemeralStorageDir to null", () => {
			const host = createTestHost()

			expect(getPrivate(host, "ephemeralStorageDir")).toBeNull()
		})

		it("should clean up ephemeral storage directory on dispose", async () => {
			const host = createTestHost({ ephemeral: true })

			// Set up a mock ephemeral storage directory
			const mockEphemeralDir = "/tmp/roo-cli-test-ephemeral-cleanup"
			setPrivate(host, "ephemeralStorageDir", mockEphemeralDir)

			// Mock fs.promises.rm
			const rmMock = vi.spyOn(fs.promises, "rm").mockResolvedValue(undefined)

			await host.dispose()

			expect(rmMock).toHaveBeenCalledWith(mockEphemeralDir, { recursive: true, force: true })
			expect(getPrivate(host, "ephemeralStorageDir")).toBeNull()

			rmMock.mockRestore()
		})

		it("should not clean up when ephemeralStorageDir is null", async () => {
			const host = createTestHost()

			// ephemeralStorageDir is null by default
			expect(getPrivate(host, "ephemeralStorageDir")).toBeNull()

			const rmMock = vi.spyOn(fs.promises, "rm").mockResolvedValue(undefined)

			await host.dispose()

			// rm should not be called when there's no ephemeral storage
			expect(rmMock).not.toHaveBeenCalled()

			rmMock.mockRestore()
		})

		it("should handle ephemeral storage cleanup errors gracefully", async () => {
			const host = createTestHost({ ephemeral: true })

			// Set up a mock ephemeral storage directory
			setPrivate(host, "ephemeralStorageDir", "/tmp/roo-cli-test-ephemeral-error")

			// Mock fs.promises.rm to throw an error
			const rmMock = vi.spyOn(fs.promises, "rm").mockRejectedValue(new Error("Cleanup failed"))

			// dispose should not throw even if cleanup fails
			await expect(host.dispose()).resolves.toBeUndefined()

			rmMock.mockRestore()
		})

		it("should not affect normal mode when ephemeral is false", () => {
			const host = createTestHost({ ephemeral: false })

			const options = getPrivate<ExtensionHostOptions>(host, "options")
			expect(options.ephemeral).toBe(false)
			expect(getPrivate(host, "ephemeralStorageDir")).toBeNull()
		})
	})
})
