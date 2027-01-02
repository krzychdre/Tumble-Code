import { PassThrough, Readable } from "stream"
import fs from "fs"
import path from "path"
import os from "os"

import type { MockInstance } from "vitest"

import { combinePromptAndStdin, readPipedStdin, run } from "../run.js"
import { getSettingsPath } from "@/lib/storage/settings.js"
import { getConfigDir } from "@/lib/storage/config-dir.js"
import type { FlagOptions } from "@/types/index.js"
import { CLEAR_SCREEN } from "@/ui/utils/clearTerminal.js"

const mockGetOpenAiCodexAuthStatus = vi.hoisted(() => vi.fn(async () => ({ authenticated: true })))
const migration = vi.hoisted(() => ({ moved: false }))

// Point the real settings storage at a temp dir via the leaf config-dir module.
// The factory needs a concrete default for modules that call getConfigDir()
// at import time.
vi.mock("@/lib/storage/config-dir.js", () => ({
	getConfigDir: vi.fn(() => path.join(os.tmpdir(), "cli-config-dir-default")),
}))

vi.mock("@/lib/storage/migrate-cli-settings.js", () => ({
	get cliSettingsMoved() {
		return migration.moved
	},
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
				workspacePath?: string
				mode?: string
				providerOverride?: Record<string, unknown>
				commandExecutionTimeout?: number
				vscodeSettings?: Record<string, unknown>
				codeIndexSettings?: Record<string, unknown>
				maxParallelSubagents?: number
				mcpSettingsPath?: string
		  },
}))

vi.mock("@/agent/index.js", () => {
	class MockExtensionHost {
		constructor(options: unknown) {
			mockHost.lastOptions = options as typeof mockHost.lastOptions
		}

		async activate(): Promise<void> {}
		async startSession(): Promise<void> {}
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

const main = { apiProvider: "openrouter", openRouterApiKey: "sk-main", openRouterModelId: "x/main" }
const local = {
	apiProvider: "openai",
	openAiApiKey: "sk-local",
	openAiModelId: "GLM-5.3",
	openAiBaseUrl: "http://l/v1",
}

/** Writes the settings file of the temp config directory, with profiles to start on unless `settings` has its own. */
function writeSettings(settings: Record<string, unknown> = {}) {
	const profiles = { current: "main", modes: { ask: "local" }, list: { main, local } }
	fs.writeFileSync(getSettingsPath(), JSON.stringify({ profiles, ...settings }))
}

describe("run start provider", () => {
	let tempDir: string
	let exitSpy: MockInstance<typeof process.exit>
	let errorSpy: MockInstance<typeof console.error>
	const exitError = new Error("process.exit")

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-start-test-"))
		mockGetConfigDir.mockReturnValue(tempDir)
		mockHost.lastOptions = undefined
		mockGetOpenAiCodexAuthStatus.mockResolvedValue({ authenticated: true })
		vi.stubEnv("ANTHROPIC_API_KEY", "")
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

	/** Runs to the end; `failed` when the start exited with 1, and the lines printed with console.error. */
	async function start(flags: Partial<FlagOptions> = {}) {
		exitSpy.mockClear()
		errorSpy.mockClear()
		await run("hello", baseFlags(flags)).catch((error) => {
			if (error !== exitError) throw error
		})
		return {
			failed: exitSpy.mock.calls[0]?.[0] === 1,
			errors: errorSpy.mock.calls.map((call) => String(call[0])),
		}
	}

	it("lets the extension pick the mode's profile when no flag overrides it", async () => {
		writeSettings({ mode: "architect" })

		expect((await start()).failed).toBe(false)
		expect(mockHost.lastOptions).toMatchObject({ mode: "architect", providerOverride: undefined })
	})

	describe("with a stdin that nothing ever ends", () => {
		// The stdin a process runner can pass: no TTY, and nothing ever ends it.
		const stdinFd = process.stdin.fd
		let stdin: PassThrough
		let stdinSpy: MockInstance<() => typeof process.stdin>
		let fstatSpy: MockInstance<typeof fs.fstatSync>

		beforeEach(() => {
			stdin = Object.assign(new PassThrough(), { fd: stdinFd })
			stdinSpy = vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin)
		})

		afterEach(() => {
			fstatSpy.mockRestore()
			stdinSpy.mockRestore()
		})

		/** Answers what the CLI asks `fs.fstatSync` about fd 0: a FIFO, or a handle of neither FIFO nor file kind. */
		function reportStdinKind(kind: "fifo" | "other") {
			const stats = { isFIFO: () => kind === "fifo", isFile: () => false } as fs.Stats
			const fstatSync = fs.fstatSync
			fstatSpy = vi
				.spyOn(fs, "fstatSync")
				.mockImplementation(((fd: number) => (fd === stdinFd ? stats : fstatSync(fd))) as typeof fs.fstatSync)
		}

		it("starts on the prompt argument without waiting for a stdin of an unknown kind", async () => {
			writeSettings()
			reportStdinKind("other")

			expect((await start()).failed).toBe(false)
		})

		it("keeps waiting for EOF on a FIFO even with a prompt argument", async () => {
			writeSettings()
			reportStdinKind("fifo")
			let settled = false
			const pendingRun = start().then((result) => {
				settled = true
				return result
			})

			await new Promise((resolve) => setTimeout(resolve, 300))
			expect(settled).toBe(false)

			// End the read so the run finishes instead of leaking into the next test.
			stdin.destroy()
			await pendingRun
		})
	})

	it.each([
		["the mode's own profile", "ask", local],
		["the current profile for a mode without one", "code", main],
	])("runs %s as the override of an --ephemeral run, which writes no file", async (_case, mode, profile) => {
		writeSettings()

		await start({ mode, ephemeral: true })

		expect(mockHost.lastOptions?.providerOverride).toEqual(profile)
	})

	it("makes the provider flags an override of the start profile", async () => {
		writeSettings()

		await start({ model: "x/other", reasoningEffort: "high" })

		expect(mockHost.lastOptions?.providerOverride).toEqual({
			...main,
			openRouterModelId: "x/other",
			enableReasoningEffort: true,
			reasoningEffort: "high",
		})
	})

	it("starts without a key in the profile when the provider's key variable has one", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-env")
		writeSettings({ profiles: { current: "a", list: { a: { apiProvider: "anthropic" } } } })

		expect((await start()).failed).toBe(false)
	})

	it("warns about every profile entry the extension skips", async () => {
		writeSettings({
			profiles: { current: "main", list: { main, typo: { apiProvider: "anthropic", apiKeyy: "k" } } },
		})

		const { failed, errors } = await start()

		expect(failed).toBe(false)
		expect(errors).toContain(`[CLI] Warning: ${getSettingsPath()}: skipped profile "typo": unknown key apiKeyy`)
	})

	it.each<[string, Record<string, unknown> | undefined, Partial<FlagOptions>, string]>([
		["no profile and no flags", undefined, {}, "No provider profile for code mode"],
		[
			"a profile of a provider the CLI cannot run",
			{ current: "lm", list: { lm: { apiProvider: "vscode-lm" } } },
			{},
			'Profile "lm" (code mode) runs provider vscode-lm, which the CLI cannot run',
		],
		[
			"a profile without a key",
			{ current: "a", list: { a: { apiProvider: "anthropic" } } },
			{},
			'Profile "a" (code mode) has no API key for anthropic.',
		],
		[
			"a provider without a default model and no model",
			{ current: "o", list: { o: { apiProvider: "ollama" } } },
			{},
			'Profile "o" (code mode) names no model for ollama.',
		],
		["an unknown --provider", undefined, { provider: "nope" }, "Invalid provider: nope"],
		[
			"an unknown --reasoning-effort",
			undefined,
			{ reasoningEffort: "huge" as never },
			"Invalid reasoning effort: huge",
		],
		[
			"openai-codex in an --ephemeral run",
			undefined,
			{ provider: "openai-codex", ephemeral: true },
			"--ephemeral cannot be used with the openai-codex provider.",
		],
	])("stops on %s", async (_case, profiles, flags, message) => {
		writeSettings(profiles ? { profiles } : { profiles: undefined })

		const { failed, errors } = await start(flags)

		expect(failed).toBe(true)
		expect(errors[0]).toContain(message)
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it.each<[string, Record<string, unknown>, Partial<FlagOptions>]>([
		["in the profile", { anthropicBaseUrl: "https://proxy.example" }, {}],
		["with --base-url", {}, { baseUrl: "https://proxy.example" }],
	])("stops on a profile whose base URL is set %s: the key variable is not sent there", async (_, own, flags) => {
		vi.stubEnv("ANTHROPIC_API_KEY", "sk-env")
		writeSettings({ profiles: { current: "a", list: { a: { apiProvider: "anthropic", ...own } } } })

		const { failed, errors } = await start(flags)

		expect(failed).toBe(true)
		expect(errors[0]).toContain("has no API key for anthropic.")
		expect(errors[1]).toBe(`[CLI] Set apiKey in the profile in ${getSettingsPath()}.`)
	})

	it("names the key variable a profile without a key can use", async () => {
		writeSettings({ profiles: { current: "a", list: { a: { apiProvider: "anthropic" } } } })

		const { errors } = await start()

		expect(errors[1]).toBe(`[CLI] Set apiKey in the profile in ${getSettingsPath()}, or set ANTHROPIC_API_KEY.`)
	})

	it("stops on openai-codex until the subscription login has completed", async () => {
		mockGetOpenAiCodexAuthStatus.mockResolvedValue({ authenticated: false })
		writeSettings()

		const { failed, errors } = await start({ provider: "openai-codex" })

		expect(failed).toBe(true)
		expect(errors[0]).toBe("[CLI] Error: OpenAI Codex is not authenticated.")
	})

	it("hands the code index of the file to the host, and stops on a malformed entry", async () => {
		writeSettings({ codeIndex: { qdrantUrl: "http://localhost:6333", embedder: "ollama" } })
		await start()
		expect(mockHost.lastOptions?.codeIndexSettings).toMatchObject({
			codebaseIndexEnabled: true,
			codebaseIndexQdrantUrl: "http://localhost:6333",
			codebaseIndexEmbedderProvider: "ollama",
		})

		mockHost.lastOptions = undefined
		writeSettings({ codeIndex: { embedder: "vercel-ai-gateway" } })
		const { failed, errors } = await start()
		expect(failed).toBe(true)
		expect(errors[0]).toContain("codeIndex.embedder must be one of")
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
			writeSettings()

			await run("hello", baseFlags({ workspace: undefined }))

			// -w is undefined → process.cwd() must be used, never a persisted workspace.
			expect(mockHost.lastOptions?.workspacePath).toBe(process.cwd())
		} finally {
			exitSpy.mockRestore()
		}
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
		writeSettings()

		await runWithExitThrowing()

		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(300)
	})

	it("takes the settings value, and 0 for no limit", async () => {
		writeSettings({ commandExecutionTimeout: 1800 })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(1800)

		writeSettings({ commandExecutionTimeout: 0 })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(0)
	})

	it("takes the editor's value from the vscode section when the file sets none, and hands the section to the host", async () => {
		const vscode = { settings: { commandExecutionTimeout: 900, autoCondenseContextPercent: 80 } }
		writeSettings({ vscode })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(900)
		expect(mockHost.lastOptions?.vscodeSettings).toEqual(vscode.settings)

		writeSettings({ commandExecutionTimeout: 1800, vscode })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(1800)
	})

	it("the flag wins over the settings value", async () => {
		writeSettings({ commandExecutionTimeout: 1800 })

		await runWithExitThrowing({ commandExecutionTimeout: "3600" })

		expect(mockHost.lastOptions?.commandExecutionTimeout).toBe(3600)
	})

	it.each(["10m", "", "-1", "1.5"])("rejects the flag value %j and names the flag", async (value) => {
		writeSettings()

		const { outcome, errors } = await runWithExitThrowing({ commandExecutionTimeout: value })

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain("--command-execution-timeout must be a whole number of seconds")
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it("rejects a malformed settings value and names the settings file", async () => {
		writeSettings({ commandExecutionTimeout: "10m" as never })

		const { outcome, errors } = await runWithExitThrowing()

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain(`commandExecutionTimeout in ${getSettingsPath()} must be a whole number of seconds`)
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it.each([20, -1])("passes maxParallelSubagents %j from the settings file", async (value) => {
		writeSettings({ maxParallelSubagents: value })
		await runWithExitThrowing()
		expect(mockHost.lastOptions?.maxParallelSubagents).toBe(value)
	})

	it.each([21, -2, 2.5, "4"])("rejects maxParallelSubagents %j", async (value) => {
		writeSettings({ maxParallelSubagents: value as never })

		const { outcome, errors } = await runWithExitThrowing()

		expect(outcome).toBe("failed")
		expect(errors[0]).toContain(`Invalid maxParallelSubagents in ${getSettingsPath()}`)
		expect(mockHost.lastOptions).toBeUndefined()
	})

	it("rejects a value too large for a timer, which would stop every command at once", async () => {
		writeSettings()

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

	it("defaults to mcp.json next to settings.json", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			writeSettings()

			await run("hello", baseFlags())

			expect(mockHost.lastOptions?.mcpSettingsPath).toBe(path.join(tempDir, "mcp.json"))
		} finally {
			exitSpy.mockRestore()
		}
	})

	it("uses mcpSettingsPath from the settings file", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)

		try {
			writeSettings({ mcpSettingsPath: "~/shared/mcp_settings.json" })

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
		writeSettings()

		// A relative --terminal-shell is ignored with a warning on every platform.
		await run("hello", baseFlags({ print: false, terminalShell: "not-absolute" }))

		expect(writeSpy).toHaveBeenCalledWith(CLEAR_SCREEN)
		expect(writeSpy.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toContain("\x1b[3J")

		const clearOrder = writeSpy.mock.invocationCallOrder[writeSpy.mock.calls.findIndex(([c]) => c === CLEAR_SCREEN)]
		const warningIndex = errorSpy.mock.calls.findIndex(([line]) => String(line).includes("--terminal-shell"))
		expect(warningIndex).toBeGreaterThanOrEqual(0)
		expect(clearOrder).toBeLessThan(errorSpy.mock.invocationCallOrder[warningIndex]!)
	})

	it("leaves the screen alone after index.ts printed the move of cli-settings.json", async () => {
		const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		vi.spyOn(process, "exit").mockImplementation((() => {}) as unknown as typeof process.exit)
		migration.moved = true
		writeSettings()

		try {
			await run("hello", baseFlags({ print: false }))
		} finally {
			migration.moved = false
		}

		expect(writeSpy).not.toHaveBeenCalledWith(CLEAR_SCREEN)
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
		writeSettings()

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
		writeSettings()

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
		writeSettings()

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
		writeSettings()

		await expect(run(undefined, baseFlags({ ...flags, resume: true }))).rejects.toBe(exitError)
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--resume"))
	})

	it.each([
		["--continue", { print: false, continue: true }],
		["--session-id", { print: false, sessionId: "8b3e0f65-3a3c-4c55-9f0d-2c1b4f1f7a11" }],
		["--resume", { print: false, resume: true }],
	] as const)("rejects --ephemeral together with %s", async (_name, flags) => {
		const exitError = new Error("process.exit")
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw exitError
		}) as unknown as typeof process.exit)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		writeSettings()

		await expect(run(undefined, baseFlags({ ...flags, ephemeral: true }))).rejects.toBe(exitError)
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("--ephemeral"))
	})
})

describe("piped stdin in --print mode", () => {
	it("combines prompt and stdin appropriately", () => {
		expect(combinePromptAndStdin("Summarize this", "line 1\nline 2")).toBe("Summarize this\n\nline 1\nline 2")
		expect(combinePromptAndStdin(undefined, "  piped prompt  ")).toBe("piped prompt")
		expect(combinePromptAndStdin("Only prompt", "   \n  ")).toBe("Only prompt")
		expect(combinePromptAndStdin(undefined, "")).toBeUndefined()
	})

	it("reads data from a readable stream and resolves empty for TTY, ended, or destroyed streams", async () => {
		const dataStream = Readable.from([Buffer.from("hello "), "world"])
		await expect(readPipedStdin(dataStream)).resolves.toBe("hello world")

		const ttyStream = Object.assign(Readable.from(["ignored"]), { isTTY: true })
		await expect(readPipedStdin(ttyStream)).resolves.toBe("")

		const endedStream = Readable.from([])
		endedStream.resume()
		await new Promise((resolve) => endedStream.once("end", resolve))
		await expect(readPipedStdin(endedStream)).resolves.toBe("")

		const destroyedStream = Readable.from(["ignored"])
		destroyedStream.destroy()
		await expect(readPipedStdin(destroyedStream)).resolves.toBe("")
	})

	it("resolves empty without hanging when an empty stdin closes", async () => {
		const empty = new Readable({
			read() {
				this.push(null)
			},
		})
		await expect(readPipedStdin(empty)).resolves.toBe("")
	})
})
