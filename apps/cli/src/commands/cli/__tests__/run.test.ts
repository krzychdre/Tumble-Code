import fs from "fs"
import path from "path"
import os from "os"

import type { MockInstance } from "vitest"

import { openAiCodexDefaultModelId, openAiModelInfoSaneDefaults } from "@tumble-code/types"

import { providerRequiresApiKey, getEnvVarName, keylessProviders, getBaseUrlField } from "@/lib/utils/provider-types.js"

import { run } from "../run.js"
import { loadSettings, saveSettings, getSettingsPath } from "@/lib/storage/settings.js"
import { vscodeProfilesEnvelope } from "@/lib/utils/__tests__/vscode-profiles-envelope.js"
import { readVsCodeConfig } from "@/lib/utils/vscode-config.js"
import { getConfigDir } from "@/lib/storage/config-dir.js"
import type { FlagOptions } from "@/types/index.js"
import { CLEAR_SCREEN } from "@/ui/utils/clearTerminal.js"

const mockGetOpenAiCodexAuthStatus = vi.hoisted(() => vi.fn(async () => ({ authenticated: true })))

// Point the real settings storage at a temp dir via the leaf config-dir module.
// The factory needs a concrete default for modules that call getConfigDir()
// at import time.
vi.mock("@/lib/storage/config-dir.js", () => ({
	getConfigDir: vi.fn(() => path.join(os.tmpdir(), "cli-config-dir-default")),
}))

// Keep the run deterministic: no VS Code state on disk may leak a provider in.
vi.mock("@/lib/utils/vscode-config.js", () => ({
	readVsCodeConfig: vi.fn(() => undefined),
}))

vi.mock("@/commands/auth/openai-codex.js", () => ({
	getOpenAiCodexAuthStatus: mockGetOpenAiCodexAuthStatus,
}))

// Capture what the extension host is constructed with, without booting the
// real extension bundle.
const mockHost = vi.hoisted(() => ({
	runTaskError: undefined as Error | undefined,
	lastOptions: undefined as
		| undefined
		| {
				provider?: string
				workspacePath?: string
				model?: string
				baseUrl?: string
				mode?: string
				reasoningEffort?: string
				apiKey?: string
				modelSettings?: { contextWindow?: number; inputPrice?: number; reasoningEffort?: string }
				commandExecutionTimeout?: number
				vscodeSettings?: Record<string, unknown>
				codeIndexSettings?: Record<string, unknown>
				maxParallelSubagents?: number
				mcpSettingsPath?: string
				modeProviderSettings?: {
					base: Record<string, unknown>
					modes: Record<string, Record<string, unknown>>
				}
				resolveModelProviderSettings?: (mode: string, model: string) => Record<string, unknown>
				saveModelChoice?: (mode: string, model: string) => Promise<Record<string, unknown>>
		  },
}))

vi.mock("@/agent/index.js", () => {
	class MockExtensionHost {
		constructor(options: unknown) {
			mockHost.lastOptions = options as { provider?: string }
		}

		async activate(): Promise<void> {}
		async runTask(): Promise<void> {
			if (mockHost.runTaskError) {
				throw mockHost.runTaskError
			}
		}
		async resumeTask(): Promise<void> {}
		async dispose(): Promise<void> {}
	}

	return { ExtensionHost: MockExtensionHost }
})

// The interactive branch imports ink and the App lazily. Keep ink real except
// for `render`, so no frame is ever drawn, and stub the App so the whole UI
// tree is not loaded for a test about the startup sequence.
vi.mock("ink", async (importOriginal) => ({
	...(await importOriginal<typeof import("ink")>()),
	render: vi.fn(() => ({ unmount: () => {}, waitUntilExit: async () => {} })),
}))

vi.mock("@/ui/App.js", () => ({ App: () => null }))

const mockGetConfigDir = getConfigDir as unknown as ReturnType<typeof vi.fn>

function baseFlags(overrides: Partial<FlagOptions> = {}): FlagOptions {
	return {
		promptFile: undefined,
		createWithSessionId: undefined,
		sessionId: undefined,
		continue: false,
		workspace: undefined,
		print: true,
		extension: undefined,
		debug: false,
		requireApproval: false,
		exitOnError: false,
		provider: undefined,
		model: undefined,
		baseUrl: undefined,
		mode: undefined,
		terminalShell: undefined,
		reasoningEffort: undefined,
		consecutiveMistakeLimit: undefined,
		commandExecutionTimeout: undefined,
		ephemeral: false,
		oneshot: false,
		resume: false,
		outputFormat: undefined,
		...overrides,
	}
}

describe("provider-aware API-key gate", () => {
	it("keyless providers do not require a key", () => {
		expect(providerRequiresApiKey("ollama")).toBe(false)
		expect(providerRequiresApiKey("lmstudio")).toBe(false)
		expect(providerRequiresApiKey("bedrock")).toBe(false)
		expect(providerRequiresApiKey("qwen-code")).toBe(false)
		expect(providerRequiresApiKey("vertex")).toBe(false)
		expect(providerRequiresApiKey("openai-codex")).toBe(false)
	})

	it("every keyless provider is listed in keylessProviders", () => {
		for (const provider of ["ollama", "lmstudio", "bedrock", "qwen-code", "vertex", "openai-codex"]) {
			expect(keylessProviders).toContain(provider)
		}
	})

	it("keyed providers require a key and expose its env var", () => {
		expect(providerRequiresApiKey("anthropic")).toBe(true)
		expect(providerRequiresApiKey("openrouter")).toBe(true)
		expect(getEnvVarName("openrouter")).toBe("OPENROUTER_API_KEY")
		expect(getEnvVarName("lmstudio")).toBeNull()
	})
})

describe("run provider requirements shared with the settings UI", () => {
	let tempDir: string
	let exitSpy: MockInstance<typeof process.exit>
	let errorSpy: MockInstance<typeof console.error>
	const exitError = new Error("process.exit")

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-requirements-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		vi.stubEnv("OPENAI_API_KEY", "test-key")
		exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		exitSpy.mockRestore()
		errorSpy.mockRestore()
		vi.unstubAllEnvs()
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	async function runToEnd(flags: Partial<FlagOptions>) {
		await run("hello", baseFlags(flags)).catch((error) => {
			if (error !== exitError) throw error
		})
		// A finished print run exits with 0; a failed start exits with 1 first.
		expect(exitSpy.mock.calls[0]?.[0]).not.toBe(1)
	}

	it.each(["ollama", "lmstudio", "openai"] as const)(
		"%s without a model stops with a model error",
		async (provider) => {
			await expect(run("hello", baseFlags({ provider, baseUrl: "http://localhost:1234/v1" }))).rejects.toBe(
				exitError,
			)

			expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`No model given for ${provider}`))
			expect(mockHost.lastOptions).toBeUndefined()
		},
	)

	it("ollama passes an API key on to its settings", async () => {
		vi.stubEnv("OLLAMA_API_KEY", "ollama-key")
		await runToEnd({ provider: "ollama", model: "qwen3" })

		expect(mockHost.lastOptions?.apiKey).toBe("ollama-key")
		expect(mockHost.lastOptions?.modeProviderSettings?.base).toMatchObject({
			apiProvider: "ollama",
			ollamaModelId: "qwen3",
			ollamaApiKey: "ollama-key",
		})
	})

	it("ollama still runs without an API key", async () => {
		await runToEnd({ provider: "ollama", model: "qwen3" })

		expect(mockHost.lastOptions?.provider).toBe("ollama")
		expect(mockHost.lastOptions?.apiKey).toBeUndefined()
	})

	const openAiConnection = {
		provider: "openai" as const,
		model: "GLM-5.3-NVFP4",
		baseUrl: "http://localhost:8000/v1",
	}

	it("hands the code index of the file to the host, and stops on a malformed entry", async () => {
		await saveSettings({
			...openAiConnection,
			codeIndex: { qdrantUrl: "http://localhost:6333", embedder: "ollama" },
		})
		await runToEnd({})
		expect(mockHost.lastOptions?.codeIndexSettings).toMatchObject({
			codebaseIndexEnabled: true,
			codebaseIndexQdrantUrl: "http://localhost:6333",
			codebaseIndexEmbedderProvider: "ollama",
		})

		mockHost.lastOptions = undefined
		await saveSettings({ ...openAiConnection, codeIndex: { embedder: "vercel-ai-gateway" as never } })
		await expect(run("hello", baseFlags({}))).rejects.toBe(exitError)
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("codeIndex.embedder must be one of"))
		expect(mockHost.lastOptions).toBeUndefined()
	})

	describe("with the VS Code profiles in the vscode section", () => {
		beforeEach(() => {
			vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-key")
			// A base URL from the environment would replace the profile's connection.
			vi.stubEnv("ANTHROPIC_BASE_URL", undefined)
		})

		it("runs every mode on its VS Code profile, with the profile's model facts, when the file names no provider", async () => {
			await saveSettings({ vscode: { profiles: vscodeProfilesEnvelope() } })

			await runToEnd({})

			expect(mockHost.lastOptions).toMatchObject({
				provider: "openai",
				model: "GLM-5.3-NVFP4",
				baseUrl: "http://192.168.50.194:11111/v1",
				apiKey: "test-key",
				reasoningEffort: "high",
			})
			expect(mockHost.lastOptions?.modelSettings?.contextWindow).toBe(1_048_576)
			expect(mockHost.lastOptions?.modeProviderSettings?.base).toMatchObject({
				modelTemperature: 0.6,
				openAiHeaders: { "X-Team": "qub-it" },
			})
			expect(mockHost.lastOptions?.modeProviderSettings?.modes.architect).toMatchObject({
				apiProvider: "anthropic",
				apiModelId: "claude-opus-5-5",
				apiKey: "anthropic-key",
				slimToolset: true,
			})
		})

		it("keeps the key the CLI stored itself for the profile's provider", async () => {
			vi.stubEnv("ANTHROPIC_API_KEY", undefined)
			vi.mocked(readVsCodeConfig).mockReturnValueOnce({ provider: "anthropic", apiKey: "stored-anthropic-key" })
			await saveSettings({ vscode: { profiles: vscodeProfilesEnvelope() } })

			await runToEnd({})

			expect(mockHost.lastOptions?.modeProviderSettings?.modes.architect).toMatchObject({
				apiKey: "stored-anthropic-key",
			})
		})

		it("never sends a key stored for another provider", async () => {
			vi.stubEnv("OPENAI_API_KEY", undefined)
			vi.mocked(readVsCodeConfig).mockReturnValueOnce({ provider: "anthropic", apiKey: "stored-anthropic-key" })
			await saveSettings({ vscode: { profiles: vscodeProfilesEnvelope() } })

			await expect(run("hello", baseFlags({}))).rejects.toBe(exitError)

			expect(exitSpy).toHaveBeenCalledWith(1)
			expect(mockHost.lastOptions).toBeUndefined()
		})

		it("the file's models entry wins field by field over the profile", async () => {
			await saveSettings({
				vscode: { profiles: vscodeProfilesEnvelope() },
				models: { "GLM-5.3-NVFP4": { contextWindow: 200_000 } },
			})

			await runToEnd({})

			expect(mockHost.lastOptions?.modelSettings).toMatchObject({
				contextWindow: 200_000,
				reasoningEffort: "high",
			})
		})

		it("the file's own provider wins, and the profile's model facts stay with the profile's connection", async () => {
			await saveSettings({
				provider: "openai",
				baseUrl: "http://192.168.50.244:18020/v1",
				model: "Qwen3.8-27B",
				vscode: { profiles: vscodeProfilesEnvelope() },
			})

			await runToEnd({})

			expect(mockHost.lastOptions).toMatchObject({
				model: "Qwen3.8-27B",
				baseUrl: "http://192.168.50.244:18020/v1",
			})
			expect(mockHost.lastOptions?.modelSettings).toBeUndefined()
			expect(mockHost.lastOptions?.modeProviderSettings?.modes.architect).toMatchObject({
				apiProvider: "openai",
				openAiModelId: "Qwen3.8-27B",
			})
		})
	})
})

describe("run OpenAI Codex OAuth configuration", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-codex-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		mockGetOpenAiCodexAuthStatus.mockResolvedValue({ authenticated: true })
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("runs keyless with the provider-specific default model", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)
		try {
			await run("hello", baseFlags({ provider: "openai-codex" }))
			expect(mockHost.lastOptions?.provider).toBe("openai-codex")
			expect(mockHost.lastOptions?.model).toBe(openAiCodexDefaultModelId)
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("rejects ephemeral mode because it cannot see the persistent OAuth login", async () => {
		const exitError = new Error("process.exit")
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await expect(run("hello", baseFlags({ provider: "openai-codex", ephemeral: true }))).rejects.toBe(exitError)
			expect(errorSpy).toHaveBeenCalledWith(
				"[CLI] Error: --ephemeral cannot be used with the openai-codex provider.",
			)
		} finally {
			exitSpy.mockRestore()
			errorSpy.mockRestore()
		}
	})

	it("rejects a normal run until the subscription login has completed", async () => {
		mockGetOpenAiCodexAuthStatus.mockResolvedValue({ authenticated: false })
		const exitError = new Error("process.exit")
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await expect(run("hello", baseFlags({ provider: "openai-codex" }))).rejects.toBe(exitError)
			expect(errorSpy).toHaveBeenCalledWith("[CLI] Error: OpenAI Codex is not authenticated.")
			expect(mockHost.lastOptions).toBeUndefined()
		} finally {
			exitSpy.mockRestore()
			errorSpy.mockRestore()
		}
	})
})

describe("run command --prompt-file option", () => {
	let tempDir: string
	let promptFilePath: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-test-"))
		promptFilePath = path.join(tempDir, "prompt.md")
	})

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("should read prompt from file when --prompt-file is provided", () => {
		const promptContent = `This is a test prompt with special characters:
- Quotes: "hello" and 'world'
- Backticks: \`code\`
- Newlines and tabs
- Unicode: 你好 🎉`

		fs.writeFileSync(promptFilePath, promptContent)

		// Verify the file was written correctly
		const readContent = fs.readFileSync(promptFilePath, "utf-8")
		expect(readContent).toBe(promptContent)
	})

	it("should handle multi-line prompts correctly", () => {
		const multiLinePrompt = `Line 1
Line 2
Line 3

Empty line above
\tTabbed line
  Indented line`

		fs.writeFileSync(promptFilePath, multiLinePrompt)
		const readContent = fs.readFileSync(promptFilePath, "utf-8")

		expect(readContent).toBe(multiLinePrompt)
		expect(readContent.split("\n")).toHaveLength(7)
	})

	it("should handle very long prompts that would exceed ARG_MAX", () => {
		// ARG_MAX is typically 128KB-2MB, so let's test with a 500KB prompt
		const longPrompt = "x".repeat(500 * 1024)

		fs.writeFileSync(promptFilePath, longPrompt)
		const readContent = fs.readFileSync(promptFilePath, "utf-8")

		expect(readContent.length).toBe(500 * 1024)
		expect(readContent).toBe(longPrompt)
	})

	it("should preserve shell-sensitive characters", () => {
		const shellSensitivePrompt = `
$HOME
$(echo dangerous)
\`rm -rf /\`
"quoted string"
'single quoted'
$((1+1))
&&
||
;
> /dev/null
< input.txt
| grep something
*
?
[abc]
{a,b}
~
!
#comment
%s
\n\t\r
`

		fs.writeFileSync(promptFilePath, shellSensitivePrompt)
		const readContent = fs.readFileSync(promptFilePath, "utf-8")

		// All shell-sensitive characters should be preserved exactly
		expect(readContent).toBe(shellSensitivePrompt)
		expect(readContent).toContain("$HOME")
		expect(readContent).toContain("$(echo dangerous)")
		expect(readContent).toContain("`rm -rf /`")
	})
})

describe("run never writes cli-settings.json", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-readonly-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		mockGetOpenAiCodexAuthStatus.mockResolvedValue({ authenticated: true })
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	function snapshotSettingsFile() {
		return { raw: fs.readFileSync(getSettingsPath(), "utf-8"), mtimeMs: fs.statSync(getSettingsPath()).mtimeMs }
	}

	it("a bare run leaves the file byte-identical", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({ provider: "openai", model: "DeepSeek-V4-Flash-0731" })
			const before = snapshotSettingsFile()

			await run("hello", baseFlags())

			expect(mockHost.lastOptions?.model).toBe("DeepSeek-V4-Flash-0731")
			expect(snapshotSettingsFile()).toEqual(before)
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("provider, model, base-url and reasoning-effort flags apply to this run only", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({ provider: "openrouter", model: "openai/gpt-4o" })
			const before = snapshotSettingsFile()

			await run(
				"hello",
				baseFlags({
					provider: "openai",
					model: "my-custom-model",
					baseUrl: "http://localhost:1234/v1",
					reasoningEffort: "high",
				}),
			)

			expect(mockHost.lastOptions).toMatchObject({
				provider: "openai",
				model: "my-custom-model",
				baseUrl: "http://localhost:1234/v1",
				reasoningEffort: "high",
			})
			expect(snapshotSettingsFile()).toEqual(before)
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("--provider without -m never sends the model saved for another provider", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			// The model in the file belongs to openrouter; switching the run to
			// openai must fall back to the default instead (decision A3).
			await saveSettings({ provider: "openrouter", model: "openai/gpt-4o" })
			const before = snapshotSettingsFile()

			await run("hello", baseFlags({ provider: "openai" }))

			expect(mockHost.lastOptions?.provider).toBe("openai")
			expect(mockHost.lastOptions?.model).not.toBe("openai/gpt-4o")
			expect(snapshotSettingsFile()).toEqual(before)
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("--provider tumble resolves to openrouter without writing the file", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await run("hello", baseFlags({ provider: "tumble" as unknown as FlagOptions["provider"] }))

			expect(mockHost.lastOptions?.provider).toBe("openrouter")
			expect(fs.existsSync(getSettingsPath())).toBe(false)
		} finally {
			exitSpy.mockRestore()
		}
	})
})

describe("run baseUrl resolution", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-baseurl-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		mockGetOpenAiCodexAuthStatus.mockResolvedValue({ authenticated: true })
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("openai baseUrl from settings is forwarded into the ExtensionHostOptions (bug 3)", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			// The user's ~/.roo/cli-settings.json declares openai + baseUrl —
			// the effective baseUrl must reach the extension host so the
			// OpenAiHandler builds the URL against the custom backend, never
			// against https://api.openai.com/v1.
			await saveSettings({ provider: "openai", model: "local-model", baseUrl: "http://192.168.50.194:11111/v1" })

			await run("hello", baseFlags())

			expect(mockHost.lastOptions?.provider).toBe("openai")
			expect(mockHost.lastOptions?.baseUrl).toBe("http://192.168.50.194:11111/v1")
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("rejects --base-url for a provider without a base-url field", async () => {
		const exitError = new Error("process.exit")
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		try {
			// xai has no base-url field at all (its schema has no base-url key).
			expect(getBaseUrlField("xai")).toBeUndefined()

			await expect(run("hello", baseFlags({ provider: "xai", baseUrl: "http://nope" }))).rejects.toBe(exitError)

			expect(exitSpy).toHaveBeenCalledWith(1)
			expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("does not support a base URL"))
		} finally {
			exitSpy.mockRestore()
			errorSpy.mockRestore()
		}
	})

	it("drops a stale OpenAI-compatible baseUrl when switching to OpenAI Codex", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({
				provider: "openai",
				model: "local-model",
				baseUrl: "http://localhost:1234/v1",
			})

			await run("hello", baseFlags({ provider: "openai-codex" }))

			expect(mockHost.lastOptions?.provider).toBe("openai-codex")
			expect(mockHost.lastOptions?.baseUrl).toBeUndefined()
			const after = await loadSettings()
			expect(after.provider).toBe("openai")
			expect(after.baseUrl).toBe("http://localhost:1234/v1")
		} finally {
			exitSpy.mockRestore()
		}
	})
})

describe("run bare-run defaults", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("bare run (no -w) uses the current working directory as workspace", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			// Save a provider first so the run is valid (bare `tumble` reads settings).
			await saveSettings({ provider: "openrouter" })

			await run("hello", baseFlags({ workspace: undefined }))

			// -w is undefined → process.cwd() must be used, never a persisted workspace.
			expect(mockHost.lastOptions?.workspacePath).toBe(process.cwd())
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("persisted settings drive a bare run: no -w/--provider/--model flags needed", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({ provider: "openrouter", model: "openai/gpt-4o" })

			await run("hello", baseFlags({ workspace: undefined }))

			// Provider and model come from cli-settings.json (no flags given).
			expect(mockHost.lastOptions?.provider).toBe("openrouter")
			expect(mockHost.lastOptions?.model).toBe("openai/gpt-4o")
			expect(mockHost.lastOptions?.workspacePath).toBe(process.cwd())
		} finally {
			exitSpy.mockRestore()
		}
	})
})

describe("run mode and reasoning effort come from settings when no flag is given", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-defaults-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("uses the settings mode and the model's reasoning effort on a bare run", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({
				provider: "openrouter",
				model: "openai/gpt-4o",
				mode: "architect",
				models: { "openai/gpt-4o": { reasoningEffort: "max" } },
			})

			await run("hello", baseFlags())

			expect(mockHost.lastOptions?.mode).toBe("architect")
			expect(mockHost.lastOptions?.reasoningEffort).toBe("max")
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("explicit flags win over the settings values", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({
				provider: "openrouter",
				model: "openai/gpt-4o",
				mode: "architect",
				models: { "openai/gpt-4o": { reasoningEffort: "max" } },
			})

			await run("hello", baseFlags({ mode: "ask", reasoningEffort: "low" }))

			expect(mockHost.lastOptions?.mode).toBe("ask")
			expect(mockHost.lastOptions?.reasoningEffort).toBe("low")
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("falls back to code and medium without flags or settings", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({ provider: "openrouter" })

			await run("hello", baseFlags())

			expect(mockHost.lastOptions?.mode).toBe("code")
			expect(mockHost.lastOptions?.reasoningEffort).toBe("medium")
		} finally {
			exitSpy.mockRestore()
		}
	})
})

describe("run API key from the settings file", () => {
	let tempDir: string
	const savedEnv = { ...process.env }

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-apikey-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		delete process.env.OPENAI_API_KEY
		delete process.env.LOCAL_LLM_KEY
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
		process.env = { ...savedEnv }
	})

	it("a bare run takes the key from the settings file", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({
				provider: "openai",
				baseUrl: "http://192.168.50.194:11111/v1",
				model: "GLM-5.3-Flash-NVFP4",
				apiKey: "1111",
				models: { "GLM-5.3-Flash-NVFP4": { reasoningEffort: "max" } },
			})

			await run("hello", baseFlags())

			expect(exitSpy).not.toHaveBeenCalledWith(1)
			expect(mockHost.lastOptions).toMatchObject({
				provider: "openai",
				baseUrl: "http://192.168.50.194:11111/v1",
				model: "GLM-5.3-Flash-NVFP4",
				apiKey: "1111",
				reasoningEffort: "max",
			})
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("reads the key from the variable named by apiKeyEnv", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			process.env.LOCAL_LLM_KEY = "from-env"
			await saveSettings({ provider: "openai", apiKeyEnv: "LOCAL_LLM_KEY" })

			await run("hello", baseFlags())

			expect(mockHost.lastOptions?.apiKey).toBe("from-env")
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("names the unset apiKeyEnv variable when it is missing", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		try {
			await saveSettings({ provider: "openai", apiKeyEnv: "LOCAL_LLM_KEY" })

			await run("hello", baseFlags())

			expect(exitSpy).toHaveBeenCalledWith(1)
			expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("LOCAL_LLM_KEY"))
		} finally {
			exitSpy.mockRestore()
			errorSpy.mockRestore()
		}
	})
})

describe("run provider settings per mode", () => {
	let tempDir: string
	const savedEnv = { ...process.env }

	const globalSettings = {
		provider: "openai" as const,
		baseUrl: "http://192.168.50.194:11111/v1",
		model: "GLM-5.3-Flash-NVFP4",
		apiKey: "1111",
		models: {
			"GLM-5.3-Flash-NVFP4": { reasoningEffort: "max" as const },
			"GLM-5.3-NVFP4": { reasoningEffort: "high" as const },
		},
	}

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-modes-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		mockGetOpenAiCodexAuthStatus.mockResolvedValue({ authenticated: true })
		delete process.env.OPENAI_API_KEY
		delete process.env.ANTHROPIC_API_KEY
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
		process.env = { ...savedEnv }
	})

	/** Runs until the first process.exit and reports its code (print mode always exits). */
	async function runWithExitThrowing(flags: Partial<FlagOptions> = {}) {
		const exitError = new Error("process.exit")
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		try {
			await run("hello", baseFlags(flags)).catch((error) => {
				if (error !== exitError) throw error
			})
			const outcome = exitSpy.mock.calls[0]?.[0] === 1 ? "failed" : "ran"
			return { outcome, errors: errorSpy.mock.calls.map((call) => String(call[0])) }
		} finally {
			exitSpy.mockRestore()
			errorSpy.mockRestore()
		}
	}

	// The openai provider sends an effort only when its model info says so.
	const withEffort = (reasoningEffort: string) => ({
		...openAiModelInfoSaneDefaults,
		supportsReasoningEffort: true,
		reasoningEffort,
	})

	it("a mode entry changes only what it names and inherits the rest", async () => {
		await saveSettings({
			...globalSettings,
			modes: { architect: { model: "GLM-5.3-NVFP4" } },
		})

		const { outcome } = await runWithExitThrowing()

		expect(outcome).toBe("ran")
		expect(mockHost.lastOptions?.modeProviderSettings).toEqual({
			base: {
				apiProvider: "openai",
				openAiBaseUrl: "http://192.168.50.194:11111/v1",
				openAiModelId: "GLM-5.3-Flash-NVFP4",
				openAiApiKey: "1111",
				enableReasoningEffort: true,
				reasoningEffort: "max",
				openAiCustomModelInfo: withEffort("max"),
				openAiPreserveReasoning: false,
				openAiTrimOldReasoning: false,
				openAiHeaders: {},
				modelTemperature: null,
				slimToolset: false,
				slimHidesMcp: true,
				compactProfile: false,
				strictTools: false,
			},
			modes: {
				architect: {
					apiProvider: "openai",
					openAiBaseUrl: "http://192.168.50.194:11111/v1",
					openAiModelId: "GLM-5.3-NVFP4",
					openAiApiKey: "1111",
					enableReasoningEffort: true,
					reasoningEffort: "high",
					openAiCustomModelInfo: withEffort("high"),
					openAiPreserveReasoning: false,
					openAiTrimOldReasoning: false,
					openAiHeaders: {},
					modelTemperature: null,
					slimToolset: false,
					slimHidesMcp: true,
					compactProfile: false,
					strictTools: false,
				},
			},
		})
	})

	it("each mode's profile carries the request limit of the model that mode runs", async () => {
		await saveSettings({
			...globalSettings,
			models: {
				"GLM-5.3-Flash-NVFP4": { reasoningEffort: "max" as const, maxConcurrentRequests: 4 },
				"GLM-5.3-NVFP4": { reasoningEffort: "high" as const, maxConcurrentRequests: 2 },
			},
			modes: { architect: { model: "GLM-5.3-NVFP4" }, ask: { provider: "openai-codex" } },
		})

		const { outcome } = await runWithExitThrowing()

		expect(outcome).toBe("ran")
		const settings = mockHost.lastOptions?.modeProviderSettings
		// A subagent in a mode gets that mode's profile, so the limit follows the model.
		expect(settings?.base.maxConcurrentRequests).toBe(4)
		expect(settings?.modes.architect?.maxConcurrentRequests).toBe(2)
		// A model without a limit leaves the profile without one.
		expect(settings?.modes.ask?.maxConcurrentRequests).toBeUndefined()
	})

	// Before 2026-10-06 the top-level "max" went with it: an effort was shared
	// by every model, whether the model had that level or not.
	it("a mode entry naming another provider carries over no model, base URL, key or reasoning effort", async () => {
		await saveSettings({ ...globalSettings, modes: { ask: { provider: "openai-codex" } } })

		const { outcome } = await runWithExitThrowing()

		expect(outcome).toBe("ran")
		expect(mockHost.lastOptions?.modeProviderSettings?.modes.ask).toEqual({
			apiProvider: "openai-codex",
			apiModelId: openAiCodexDefaultModelId,
			enableReasoningEffort: true,
			reasoningEffort: "medium",
			modelTemperature: null,
			slimToolset: false,
			slimHidesMcp: true,
			compactProfile: false,
			strictTools: false,
		})
	})

	it("each model of the session gets its own reasoning effort", async () => {
		await saveSettings({
			...globalSettings,
			modes: { architect: { model: "GLM-5.3-NVFP4" }, ask: { model: "Qwen3.8-27B" } },
		})

		await runWithExitThrowing()

		const settings = mockHost.lastOptions?.modeProviderSettings
		expect(settings?.base.reasoningEffort).toBe("max")
		expect(settings?.modes.architect?.reasoningEffort).toBe("high")
		// No entry for Qwen: the openai provider sends no effort at all.
		expect(settings?.modes.ask).not.toHaveProperty("reasoningEffort")
		expect(settings?.modes.ask?.openAiCustomModelInfo).toBeNull()
	})

	it("the session starts with the entry of the mode it starts in", async () => {
		await saveSettings({
			...globalSettings,
			mode: "architect",
			modes: { architect: { model: "GLM-5.3-NVFP4" } },
		})

		await runWithExitThrowing()

		expect(mockHost.lastOptions).toMatchObject({
			mode: "architect",
			model: "GLM-5.3-NVFP4",
			reasoningEffort: "high",
			apiKey: "1111",
		})
	})

	it("sends the base settings even without mode entries, so no mode falls back to a stored profile", async () => {
		await saveSettings(globalSettings)

		await runWithExitThrowing()

		expect(mockHost.lastOptions?.modeProviderSettings?.modes).toEqual({})
		expect(mockHost.lastOptions?.modeProviderSettings?.base).toMatchObject({ openAiModelId: "GLM-5.3-Flash-NVFP4" })
	})

	it("any provider flag uses one configuration for every mode", async () => {
		await saveSettings({ ...globalSettings, modes: { architect: { model: "GLM-5.3-NVFP4" } } })

		await runWithExitThrowing({ model: "Qwen3.8-27B" })

		expect(mockHost.lastOptions?.model).toBe("Qwen3.8-27B")
		expect(mockHost.lastOptions?.modeProviderSettings?.modes).toEqual({})
		expect(mockHost.lastOptions?.modeProviderSettings?.base).toMatchObject({ openAiModelId: "Qwen3.8-27B" })
	})

	it("--reasoning-effort alone keeps the mode entries and sets the level for every model", async () => {
		await saveSettings({ ...globalSettings, modes: { architect: { model: "GLM-5.3-NVFP4" } } })

		await runWithExitThrowing({ reasoningEffort: "low" })

		const settings = mockHost.lastOptions?.modeProviderSettings
		expect(settings?.modes.architect).toMatchObject({ openAiModelId: "GLM-5.3-NVFP4", reasoningEffort: "low" })
		expect(settings?.base.reasoningEffort).toBe("low")
		expect(mockHost.lastOptions!.resolveModelProviderSettings!("code", "Qwen3.8-27B").reasoningEffort).toBe("low")
	})

	it("a broken mode entry fails at startup and names the mode", async () => {
		await saveSettings({ ...globalSettings, modes: { debug: { provider: "anthropic" } } })

		const { outcome, errors } = await runWithExitThrowing()

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain("modes.debug")
		expect(errors[0]).toContain("No API key provided")
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it("a model entry with an invalid reasoning effort fails at startup and names the model", async () => {
		await saveSettings({ ...globalSettings, models: { "GLM-5.3-NVFP4": { reasoningEffort: "maz" as never } } })

		const { outcome, errors } = await runWithExitThrowing()

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain(
			'models.GLM-5.3-NVFP4.reasoningEffort must be one of: none, minimal, low, medium, high, xhigh, max, unspecified, disabled, got "maz"',
		)
	})

	it("an invalid --reasoning-effort fails at startup", async () => {
		await saveSettings(globalSettings)

		const { outcome, errors } = await runWithExitThrowing({ reasoningEffort: "maz" as never })

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain("Invalid reasoning effort: maz")
	})

	it("ignores a reasoning effort at the top level or in a mode entry and says where to move it", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

		try {
			await saveSettings({
				...globalSettings,
				reasoningEffort: "max",
				modes: { architect: { model: "GLM-5.3-NVFP4", reasoningEffort: "low" } },
				models: {},
			})

			const { outcome } = await runWithExitThrowing()

			expect(outcome).toBe("ran")
			const warnings = warnSpy.mock.calls.map((call) => String(call[0]))
			expect(warnings).toContainEqual(
				expect.stringContaining(
					"reasoningEffort in " + path.join(tempDir, "cli-settings.json") + " is ignored",
				),
			)
			expect(warnings).toContainEqual(expect.stringContaining('"GLM-5.3-Flash-NVFP4": { "reasoningEffort"'))
			expect(warnings).toContainEqual(expect.stringContaining("modes.architect.reasoningEffort in"))
			expect(warnings).toContainEqual(expect.stringContaining('"GLM-5.3-NVFP4": { "reasoningEffort"'))
			expect(mockHost.lastOptions?.modeProviderSettings?.base).not.toHaveProperty("reasoningEffort")
			expect(mockHost.lastOptions?.modeProviderSettings?.modes.architect).not.toHaveProperty("reasoningEffort")
		} finally {
			warnSpy.mockRestore()
		}
	})

	describe("a model that names its modes (models.<id>.modes)", () => {
		const owner = {
			...globalSettings,
			models: {
				...globalSettings.models,
				"Qwen3.8-27B": { reasoningEffort: "xhigh" as const, modes: ["code", "debug"] },
				"Qwen3.5-4B": { baseUrl: "http://localhost:11111/v1", modelSize: "compact" as const, modes: ["ask"] },
			},
		}

		it("runs the model in every mode it lists, from the first request on", async () => {
			await saveSettings(owner)

			const { outcome } = await runWithExitThrowing()

			expect(outcome).toBe("ran")
			// The session starts in code, which the Qwen entry lists.
			expect(mockHost.lastOptions).toMatchObject({ mode: "code", model: "Qwen3.8-27B", reasoningEffort: "xhigh" })
			const settings = mockHost.lastOptions?.modeProviderSettings
			expect(settings?.modes.code).toMatchObject({ openAiModelId: "Qwen3.8-27B", reasoningEffort: "xhigh" })
			expect(settings?.modes.debug).toMatchObject({ openAiModelId: "Qwen3.8-27B", reasoningEffort: "xhigh" })
			// The model's own connection comes with it, as for a modes entry.
			expect(settings?.modes.ask).toMatchObject({
				openAiModelId: "Qwen3.5-4B",
				openAiBaseUrl: "http://localhost:11111/v1",
				openAiApiKey: "1111",
				compactProfile: true,
			})
			// Modes no model lists keep the top level.
			expect(settings?.modes).not.toHaveProperty("architect")
			expect(settings?.base).toMatchObject({ openAiModelId: "GLM-5.3-Flash-NVFP4" })
		})

		it("adds the model to a modes entry that sets only the connection", async () => {
			await saveSettings({
				...owner,
				modes: { debug: { baseUrl: "http://192.168.50.194:22222/v1" } },
			})

			await runWithExitThrowing()

			expect(mockHost.lastOptions?.modeProviderSettings?.modes.debug).toMatchObject({
				openAiModelId: "Qwen3.8-27B",
				openAiBaseUrl: "http://192.168.50.194:22222/v1",
			})
		})

		it("/model in a listed mode keeps the mode's layers", async () => {
			await saveSettings({ ...owner, modes: { debug: { baseUrl: "http://192.168.50.194:22222/v1" } } })
			await runWithExitThrowing()

			expect(mockHost.lastOptions!.resolveModelProviderSettings!("debug", "GLM-5.3-NVFP4")).toMatchObject({
				openAiModelId: "GLM-5.3-NVFP4",
				openAiBaseUrl: "http://192.168.50.194:22222/v1",
			})
		})

		it("any provider flag drops the bindings like modes", async () => {
			await saveSettings(owner)

			await runWithExitThrowing({ baseUrl: "http://localhost:9999/v1" })

			expect(mockHost.lastOptions?.model).toBe("GLM-5.3-Flash-NVFP4")
			expect(mockHost.lastOptions?.modeProviderSettings?.modes).toEqual({})
		})

		it("names models.<id>.modes when the mode it binds cannot run", async () => {
			await saveSettings({
				...owner,
				models: { ...owner.models, "claude-x": { provider: "anthropic" as const, modes: ["architect"] } },
			})

			const { outcome, errors } = await runWithExitThrowing()

			expect(outcome).toBe("failed")
			expect(errors[0]).toContain("models.claude-x.modes in")
			expect(errors[0]).toContain("No API key provided")
		})

		it("stops at startup when two places give one mode different models", async () => {
			await saveSettings({ ...owner, modes: { debug: { model: "GLM-5.3-NVFP4" } } })

			const { outcome, errors } = await runWithExitThrowing()

			expect(outcome).toBe("failed")
			expect(errors[0]).toContain(
				'models.Qwen3.8-27B.modes lists "debug", but modes.debug.model names GLM-5.3-NVFP4; keep one of them',
			)
			expect(mockHost.lastOptions).toBeUndefined()
		})

		it("stops at startup on a malformed list", async () => {
			await saveSettings({ ...owner, models: { "Qwen3.8-27B": { modes: "code" as never } } })

			const { outcome, errors } = await runWithExitThrowing()

			expect(outcome).toBe("failed")
			expect(errors[0]).toContain("models.Qwen3.8-27B.modes must be a list of mode slugs")
		})

		it("never counts modes among the keys another provider ignores", async () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

			try {
				process.env.ANTHROPIC_API_KEY = "k"
				await saveSettings({
					provider: "anthropic",
					model: "claude-x",
					models: { "claude-x": { modes: ["code"] } },
				})

				const { outcome } = await runWithExitThrowing()

				expect(outcome).toBe("ran")
				expect(warnSpy.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain("is ignored with")
			} finally {
				warnSpy.mockRestore()
			}
		})
	})

	describe("/model saves its choice", () => {
		it("hands the host a saver that keeps the choice in the settings file", async () => {
			await saveSettings(globalSettings)
			await runWithExitThrowing()

			await expect(mockHost.lastOptions!.saveModelChoice!("code", "GLM-5.3-NVFP4")).resolves.toMatchObject({
				outcome: "saved",
				key: "models.GLM-5.3-NVFP4.modes",
			})
			expect((await loadSettings()).models?.["GLM-5.3-NVFP4"]).toEqual({
				reasoningEffort: "high",
				modes: ["code"],
			})
		})

		it.each([
			[{ model: "Qwen3.8-27B" }, "--provider, --model or --base-url"],
			[{ ephemeral: true }, "--ephemeral"],
		])("keeps the choice for the session only with %o", async (flags, reason) => {
			await saveSettings(globalSettings)
			const before = fs.readFileSync(getSettingsPath(), "utf-8")
			await runWithExitThrowing(flags)

			const saved = await mockHost.lastOptions!.saveModelChoice!("code", "GLM-5.3-NVFP4")

			expect(saved).toMatchObject({ outcome: "session-only" })
			expect(saved.reason).toContain(reason)
			expect(fs.readFileSync(getSettingsPath(), "utf-8")).toBe(before)
		})
	})

	describe("a model on its own connection", () => {
		const elsewhere = {
			...globalSettings,
			models: {
				...globalSettings.models,
				"Qwen3.8-4B": { baseUrl: "http://192.168.50.194:22222/v1", modelSize: "compact" as const },
				"claude-sonnet-5-5": { provider: "anthropic" as const, apiKeyEnv: "MY_ANTHROPIC_KEY" },
			},
		}

		it("runs a model whose entry sets a base URL on that server, keeping the provider and key", async () => {
			process.env.MY_ANTHROPIC_KEY = "sk-ant"
			await saveSettings({ ...elsewhere, model: "Qwen3.8-4B" })

			const { outcome } = await runWithExitThrowing()

			expect(outcome).toBe("ran")
			expect(mockHost.lastOptions?.modeProviderSettings?.base).toMatchObject({
				apiProvider: "openai",
				openAiBaseUrl: "http://192.168.50.194:22222/v1",
				openAiApiKey: "1111",
				openAiModelId: "Qwen3.8-4B",
				compactProfile: true,
			})
		})

		it("runs a mode's model on the provider its entry names, inheriting no base URL or key", async () => {
			process.env.MY_ANTHROPIC_KEY = "sk-ant"
			await saveSettings({ ...elsewhere, modes: { ask: { model: "claude-sonnet-5-5" } } })

			await runWithExitThrowing()

			const ask = mockHost.lastOptions?.modeProviderSettings?.modes.ask
			expect(ask).toMatchObject({ apiProvider: "anthropic", apiKey: "sk-ant", apiModelId: "claude-sonnet-5-5" })
			expect(ask).not.toHaveProperty("openAiBaseUrl")
			expect(mockHost.lastOptions?.modeProviderSettings?.base).toMatchObject({ apiProvider: "openai" })
		})

		it("/model moves to the model's connection and back to the mode's", async () => {
			process.env.MY_ANTHROPIC_KEY = "sk-ant"
			await saveSettings(elsewhere)
			await runWithExitThrowing()
			const resolve = mockHost.lastOptions!.resolveModelProviderSettings!

			expect(resolve("code", "claude-sonnet-5-5")).toMatchObject({
				apiProvider: "anthropic",
				apiModelId: "claude-sonnet-5-5",
			})
			expect(resolve("code", "Qwen3.8-4B")).toMatchObject({ openAiBaseUrl: "http://192.168.50.194:22222/v1" })
			// A model without a connection of its own runs on the mode's again.
			expect(resolve("code", "GLM-5.3-NVFP4")).toMatchObject({
				apiProvider: "openai",
				openAiBaseUrl: "http://192.168.50.194:11111/v1",
				openAiModelId: "GLM-5.3-NVFP4",
				compactProfile: false,
			})
		})

		it("/model says which key is missing instead of switching", async () => {
			await saveSettings(elsewhere)
			// The entry's connection is checked at startup too, so give the key for the start only.
			process.env.MY_ANTHROPIC_KEY = "sk-ant"
			await runWithExitThrowing()
			delete process.env.MY_ANTHROPIC_KEY

			expect(() => mockHost.lastOptions!.resolveModelProviderSettings!("code", "claude-sonnet-5-5")).toThrow(
				"apiKeyEnv names MY_ANTHROPIC_KEY",
			)
		})

		it("lets the flags override the model's connection", async () => {
			process.env.MY_ANTHROPIC_KEY = "sk-ant"
			await saveSettings({ ...elsewhere, model: "Qwen3.8-4B" })

			await runWithExitThrowing({ baseUrl: "http://localhost:9999/v1" })

			expect(mockHost.lastOptions?.modeProviderSettings?.base).toMatchObject({
				openAiBaseUrl: "http://localhost:9999/v1",
				openAiModelId: "Qwen3.8-4B",
			})
		})

		it("a model entry whose connection cannot run fails at startup and names the model", async () => {
			await saveSettings(elsewhere)

			const { outcome, errors } = await runWithExitThrowing()

			expect(outcome).toBe("failed")
			expect(errors.join("\n")).toMatch(/models\.claude-sonnet-5-5 in .*MY_ANTHROPIC_KEY/)
		})
	})
})

describe("run context window per model", () => {
	let tempDir: string
	const savedEnv = { ...process.env }

	const globalSettings = {
		provider: "openai" as const,
		baseUrl: "http://192.168.50.194:11111/v1",
		model: "GLM-5.3-NVFP4",
		apiKey: "1111",
	}

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-models-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		delete process.env.OPENAI_API_KEY
		delete process.env.ANTHROPIC_API_KEY
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
		process.env = { ...savedEnv }
	})

	async function runWithExitThrowing(flags: Partial<FlagOptions> = {}) {
		const exitError = new Error("process.exit")
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

		try {
			await run("hello", baseFlags(flags)).catch((error) => {
				if (error !== exitError) throw error
			})
			const outcome = exitSpy.mock.calls[0]?.[0] === 1 ? "failed" : "ran"
			return {
				outcome,
				errors: errorSpy.mock.calls.map((call) => String(call[0])),
				warnings: warnSpy.mock.calls.map((call) => String(call[0])),
			}
		} finally {
			exitSpy.mockRestore()
			errorSpy.mockRestore()
			warnSpy.mockRestore()
		}
	}

	const sized = (contextWindow: number) => ({ ...openAiModelInfoSaneDefaults, contextWindow })

	it("sizes the model everywhere it runs: the session, the global settings and each mode", async () => {
		await saveSettings({
			...globalSettings,
			modes: { ask: { model: "GLM-5.3-Flash-NVFP4" }, architect: { apiKey: "2222" } },
			models: { "GLM-5.3-NVFP4": { contextWindow: 262_144, reasoningEffort: "high" } },
		})

		const { outcome } = await runWithExitThrowing()

		expect(outcome).toBe("ran")
		expect(mockHost.lastOptions?.modelSettings).toEqual({ contextWindow: 262_144, reasoningEffort: "high" })
		const sizedWithEffort = { ...sized(262_144), supportsReasoningEffort: true, reasoningEffort: "high" }
		expect(mockHost.lastOptions?.modeProviderSettings?.base.openAiCustomModelInfo).toEqual(sizedWithEffort)
		expect(mockHost.lastOptions?.modeProviderSettings?.modes.architect?.openAiCustomModelInfo).toEqual(
			sizedWithEffort,
		)
		// Another model, no entry: the provider's default applies.
		expect(mockHost.lastOptions?.modeProviderSettings?.modes.ask?.openAiCustomModelInfo).toBeNull()
	})

	it("follows --model", async () => {
		await saveSettings({ ...globalSettings, models: { "Qwen3.8-27B": { contextWindow: 65_536 } } })

		await runWithExitThrowing({ model: "Qwen3.8-27B" })

		expect(mockHost.lastOptions?.modelSettings).toEqual({ contextWindow: 65_536 })
		expect(mockHost.lastOptions?.modeProviderSettings?.base.openAiCustomModelInfo).toEqual(sized(65_536))
	})

	it("prices the model everywhere it runs", async () => {
		await saveSettings({
			...globalSettings,
			modes: { architect: { apiKey: "2222" } },
			models: { "GLM-5.3-NVFP4": { inputPrice: 0.6, outputPrice: 2.2 } },
		})

		const { outcome } = await runWithExitThrowing()

		expect(outcome).toBe("ran")
		const priced = { ...openAiModelInfoSaneDefaults, inputPrice: 0.6, outputPrice: 2.2 }
		expect(mockHost.lastOptions?.modeProviderSettings?.base.openAiCustomModelInfo).toEqual(priced)
		expect(mockHost.lastOptions?.modeProviderSettings?.modes.architect?.openAiCustomModelInfo).toEqual(priced)
	})

	it("returns and shortens the reasoning wherever the model whose entry asks for it runs, and only there", async () => {
		await saveSettings({
			...globalSettings,
			modes: { ask: { model: "GLM-5.3-Flash-NVFP4" }, architect: { apiKey: "2222" } },
			models: { "GLM-5.3-NVFP4": { preserveReasoning: true, trimOldReasoning: true, reasoningEffort: "max" } },
		})

		const { outcome } = await runWithExitThrowing()

		expect(outcome).toBe("ran")
		const settings = mockHost.lastOptions?.modeProviderSettings
		expect(settings?.base).toMatchObject({ openAiPreserveReasoning: true, openAiTrimOldReasoning: true })
		expect(settings?.modes.architect).toMatchObject({
			openAiPreserveReasoning: true,
			openAiTrimOldReasoning: true,
			reasoningEffort: "max",
		})
		expect(settings?.modes.ask).toMatchObject({ openAiPreserveReasoning: false, openAiTrimOldReasoning: false })
	})

	it.each(["preserveReasoning", "trimOldReasoning"])(
		"a malformed %s fails at startup and names the model",
		async (key) => {
			await saveSettings({ ...globalSettings, models: { "GLM-5.3-NVFP4": { [key]: "yes" } as never } })

			const { outcome, errors } = await runWithExitThrowing()

			expect(outcome).toBe("failed")
			expect(errors[0]).toContain(`models.GLM-5.3-NVFP4.${key} must be true or false, got "yes"`)
			expect(mockHost.lastOptions).toBeUndefined()
		},
	)

	it("a malformed price fails at startup and names the model", async () => {
		await saveSettings({ ...globalSettings, models: { "GLM-5.3-NVFP4": { outputPrice: "2.2" as never } } })

		const { outcome, errors } = await runWithExitThrowing()

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain("models.GLM-5.3-NVFP4.outputPrice must be a number of USD per million tokens")
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it("a malformed size fails at startup and names the model", async () => {
		await saveSettings({ ...globalSettings, models: { "GLM-5.3-NVFP4": { contextWindow: "262k" as never } } })

		const { outcome, errors } = await runWithExitThrowing()

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain("models.GLM-5.3-NVFP4.contextWindow must be a whole number of tokens")
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it("warns once that a size or a price is ignored on a provider that sizes and prices its models itself", async () => {
		process.env.ANTHROPIC_API_KEY = "k"
		await saveSettings({
			provider: "anthropic",
			model: "claude-x",
			modes: { ask: { apiKeyEnv: "ANTHROPIC_API_KEY" } },
			models: { "claude-x": { contextWindow: 1_000_000, inputPrice: 3, reasoningEffort: "high" } },
		})

		const { outcome, warnings } = await runWithExitThrowing()

		expect(outcome).toBe("ran")
		const ignored = warnings.filter((warning) => warning.includes("models.claude-x (contextWindow, inputPrice)"))
		expect(ignored).toHaveLength(1)
		expect(ignored[0]).toContain("ignored with the anthropic provider")
		expect(mockHost.lastOptions?.modeProviderSettings?.base).not.toHaveProperty("openAiCustomModelInfo")
		// The effort is not one of the ignored keys: every provider takes it.
		expect(mockHost.lastOptions?.modeProviderSettings?.base.reasoningEffort).toBe("high")
	})
})

describe("run command execution timeout", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-command-timeout-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		vi.stubEnv("OPENROUTER_API_KEY", "test-key")
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	async function runWithExitThrowing(flags: Partial<FlagOptions> = {}) {
		const exitError = new Error("process.exit")
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		try {
			await run("hello", baseFlags(flags)).catch((error) => {
				if (error !== exitError) throw error
			})
			const outcome = exitSpy.mock.calls[0]?.[0] === 1 ? "failed" : "ran"
			return { outcome, errors: errorSpy.mock.calls.map((call) => String(call[0])) }
		} finally {
			exitSpy.mockRestore()
			errorSpy.mockRestore()
		}
	}

	it("defaults to 300 seconds", async () => {
		await saveSettings({ provider: "openrouter" })

		await runWithExitThrowing()

		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(300)
	})

	it("takes the settings value, and 0 for no limit", async () => {
		await saveSettings({ provider: "openrouter", commandExecutionTimeout: 1800 })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(1800)

		await saveSettings({ provider: "openrouter", commandExecutionTimeout: 0 })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(0)
	})

	it("takes the editor's value from the vscode section when the file sets none, and hands the section to the host", async () => {
		const vscode = { settings: { commandExecutionTimeout: 900, autoCondenseContextPercent: 80 } }
		await saveSettings({ provider: "openrouter", vscode })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(900)
		expect(mockHost.lastOptions?.vscodeSettings).toEqual(vscode.settings)

		await saveSettings({ provider: "openrouter", commandExecutionTimeout: 1800, vscode })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(1800)
	})

	it("the flag wins over the settings value", async () => {
		await saveSettings({ provider: "openrouter", commandExecutionTimeout: 1800 })

		await runWithExitThrowing({ commandExecutionTimeout: "3600" })

		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(3600)
	})

	it.each(["10m", "", "-1", "1.5"])("rejects the flag value %j and names the flag", async (value) => {
		await saveSettings({ provider: "openrouter" })

		const { outcome, errors } = await runWithExitThrowing({ commandExecutionTimeout: value })

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain("--command-execution-timeout must be a whole number of seconds")
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it("rejects a malformed settings value and names the settings file", async () => {
		await saveSettings({ provider: "openrouter", commandExecutionTimeout: "10m" as never })

		const { outcome, errors } = await runWithExitThrowing()

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain(`commandExecutionTimeout in ${getSettingsPath()} must be a whole number of seconds`)
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it.each([20, -1])("passes maxParallelSubagents %j from the settings file", async (value) => {
		await saveSettings({ provider: "openrouter", maxParallelSubagents: value })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.maxParallelSubagents).toBe(value)
	})

	it.each([21, -2, 2.5, "4"])("rejects maxParallelSubagents %j", async (value) => {
		await saveSettings({ provider: "openrouter", maxParallelSubagents: value as never })

		const { outcome, errors } = await runWithExitThrowing()

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain(`Invalid maxParallelSubagents in ${getSettingsPath()}`)
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it("rejects a value too large for a timer, which would stop every command at once", async () => {
		await saveSettings({ provider: "openrouter" })

		const atMax = await runWithExitThrowing({ commandExecutionTimeout: "2147483" })
		expect(atMax.outcome).toBe("ran")
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(2_147_483)

		mockHost.lastOptions = undefined
		const aboveMax = await runWithExitThrowing({ commandExecutionTimeout: "2147484" })
		expect(aboveMax.outcome).toBe("failed")
		expect(aboveMax.errors[0]).toContain("from 0 (no limit) to 2147483")
		expect(mockHost.lastOptions).toBeUndefined()
	})
})

describe("run global MCP settings file", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
	})

	afterEach(() => {
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("defaults to mcp.json next to cli-settings.json", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({ provider: "openrouter" })

			await run("hello", baseFlags())

			expect(mockHost.lastOptions?.mcpSettingsPath).toBe(path.join(tempDir, "mcp.json"))
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("uses mcpSettingsPath from the settings file", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			await saveSettings({ provider: "openrouter", mcpSettingsPath: "~/shared/mcp_settings.json" })

			await run("hello", baseFlags())

			expect(mockHost.lastOptions?.mcpSettingsPath).toBe(path.join(os.homedir(), "shared", "mcp_settings.json"))
		} finally {
			exitSpy.mockRestore()
		}
	})
})

describe("run clears the screen when the interactive UI starts", () => {
	let tempDir: string
	const stdinWasTTY = process.stdin.isTTY
	const stdoutWasTTY = process.stdout.isTTY

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		process.stdin.isTTY = true
		process.stdout.isTTY = true
	})

	afterEach(() => {
		process.stdin.isTTY = stdinWasTTY
		process.stdout.isTTY = stdoutWasTTY
		vi.restoreAllMocks()
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("erases the screen, but not the scrollback, before any startup warning", async () => {
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)
		await saveSettings({ provider: "openrouter" })

		// A relative --terminal-shell is ignored with a warning on every platform.
		await run("hello", baseFlags({ print: false, terminalShell: "not-absolute" }))

		expect(writeSpy).toHaveBeenCalledWith(CLEAR_SCREEN)
		expect(writeSpy.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toContain("\x1b[3J")

		const clearOrder = writeSpy.mock.invocationCallOrder[writeSpy.mock.calls.findIndex(([c]) => c === CLEAR_SCREEN)]
		const warningIndex = errorSpy.mock.calls.findIndex(([line]) => String(line).includes("--terminal-shell"))
		expect(warningIndex).toBeGreaterThanOrEqual(0)
		expect(clearOrder).toBeLessThan(errorSpy.mock.invocationCallOrder[warningIndex]!)
	})

	// The first-run onboarding screen offered one choice and only printed how
	// to set a key; a single line now says how to choose a provider.
	it("prints a provider hint only when nothing names a provider", async () => {
		vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
		const hints = () => logSpy.mock.calls.filter(([line]) => String(line).includes("No provider configured"))

		await run("hello", baseFlags({ print: false }))

		expect(hints()).toHaveLength(1)
		expect(String(hints()[0]![0])).toContain(getSettingsPath())

		logSpy.mockClear()
		await saveSettings({ provider: "openrouter" })
		await run("hello", baseFlags({ print: false }))

		expect(hints()).toHaveLength(0)
	})

	it("leaves the screen alone in print mode", async () => {
		// Print mode flushes with `write("", callback)` and waits for the callback.
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
			_chunk: unknown,
			encodingOrCallback?: unknown,
			callback?: unknown,
		) => {
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback
			;(done as (() => void) | undefined)?.()
			return true
		}) as typeof process.stdout.write)
		vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)
		await saveSettings({ provider: "openrouter" })

		await run("hello", baseFlags({ print: true }))

		expect(writeSpy).not.toHaveBeenCalledWith(CLEAR_SCREEN)
	})
})

describe("run print mode on stderr", () => {
	let tempDir: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-crash-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		vi.stubEnv("OPENROUTER_API_KEY", "test-key")
	})

	afterEach(() => {
		mockHost.runTaskError = undefined
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	/** A print run with stdout and stderr captured. */
	async function runPrintCapturingOutput(flags: Partial<FlagOptions>) {
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
			_chunk: unknown,
			encodingOrCallback?: unknown,
			callback?: unknown,
		) => {
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback
			;(done as (() => void) | undefined)?.()
			return true
		}) as typeof process.stdout.write)
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)
		await saveSettings({ provider: "openrouter" })

		await run("hello", baseFlags({ print: true, ...flags }))

		const chunks = (spy: typeof stderrSpy | typeof stdoutSpy) => spy.mock.calls.map(([chunk]) => String(chunk))
		return { stderr: chunks(stderrSpy), stdout: chunks(stdoutSpy), exitSpy }
	}

	// While the extension host is alive, console.error goes into the debug log
	// (extension-host.ts setupQuietMode), so the report must go straight to
	// process.stderr to reach the terminal of a run without --debug.
	it("writes the error and the --debug hint with process.stderr.write, not console.error", async () => {
		mockHost.runTaskError = new Error("task loop exploded")

		const { stderr, exitSpy } = await runPrintCapturingOutput({})

		const written = stderr.join("")
		expect(written).toContain("task loop exploded")
		expect(written).toContain("--debug")
		expect(written).toContain("cli-debug.log")
		expect(exitSpy).toHaveBeenCalledWith(1)
	})

	it.each([
		[{}, "[permissions] allow: actions run without approval\n"],
		[{ requireApproval: true }, "[permissions] ask: actions wait for approval\n"],
		[{ outputFormat: "stream-json" as const }, "[permissions] allow: actions run without approval\n"],
	])("starts the run with one permissions line on stderr, flags %o", async (flags, line) => {
		const { stderr, stdout } = await runPrintCapturingOutput(flags)

		expect(stderr[0]).toBe(line)
		expect(stderr.filter((chunk) => chunk.startsWith("[permissions]"))).toHaveLength(1)
		expect(stdout.join("")).not.toContain("[permissions]")
	})
})

// UI plan §4: `tumble --resume` starts the TUI with the task history picker open.
describe("run --resume", () => {
	let tempDir: string
	const stdinWasTTY = process.stdin.isTTY
	const stdoutWasTTY = process.stdout.isTTY

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-resume-flag-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		process.stdin.isTTY = true
		process.stdout.isTTY = true
	})

	afterEach(() => {
		process.stdin.isTTY = stdinWasTTY
		process.stdout.isTTY = stdoutWasTTY
		vi.restoreAllMocks()
		mockGetConfigDir.mockReset()
		fs.rmSync(tempDir, { recursive: true, force: true })
	})

	it("tells the App to open the resume picker", async () => {
		const { render } = await import("ink")
		const renderMock = vi.mocked(render)
		renderMock.mockClear()
		vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)
		await saveSettings({ provider: "openrouter" })

		await run(undefined, baseFlags({ print: false, resume: true }))

		// The App sits under providers and the error boundary; find it by its props.
		type Element = { props: Record<string, unknown> & { children?: Element } }
		let element = renderMock.mock.calls[0]?.[0] as Element | undefined
		while (element && !("openResumePicker" in element.props)) {
			element = element.props.children
		}
		expect(element?.props.openResumePicker).toBe(true)
		// The fake stdin answers no terminal query, so the prompt hears "text".
		expect(element?.props.display).toBe("text")
	})

	it.each([
		["--print", { print: true }],
		["--continue", { print: false, continue: true }],
		["--session-id", { print: false, sessionId: "8b3e0f65-3a3c-4c55-9f0d-2c1b4f1f7a11" }],
	] as const)("rejects --resume together with %s", async (_name, flags) => {
		const exitError = new Error("process.exit")
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		await saveSettings({ provider: "openrouter" })

		await expect(run(undefined, baseFlags({ ...flags, resume: true }))).rejects.toBe(exitError)
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--resume"))
	})
})
