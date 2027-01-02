// cd src && ./node_modules/.bin/vitest run core/config/__tests__/cliSettingsMirror.spec.ts

import fs from "fs/promises"
import os from "os"
import path from "path"

import type { ExtensionContext } from "vscode"

import { buildVscodeSection, startCliSettingsMirror, writeVscodeSection } from "../cliSettingsMirror"
import type { ContextProxy } from "../ContextProxy"

/** A proxy over plain values and secrets that tells its listeners about every set. */
function proxyOf(values: Record<string, unknown>, secrets: Record<string, string> = {}) {
	const listeners = new Set<() => void>()
	return {
		getValue: (key: string) => values[key],
		getSecret: (key: string) => secrets[key],
		set(key: string, value: unknown) {
			values[key] = value
			listeners.forEach((listener) => listener())
		},
		onDidChangeValues(listener: () => void) {
			listeners.add(listener)
			return { dispose: () => listeners.delete(listener) }
		},
	}
}

/** An extension context with an empty secret storage: the mirror listens to its changes. */
function emptyContext() {
	return {
		secrets: { onDidChange: () => ({ dispose: () => {} }) },
	} as unknown as ExtensionContext
}

describe("buildVscodeSection", () => {
	it("carries the engine settings the editor has set and leaves out approvals, profiles, terminal and view state", () => {
		const codebaseIndexConfig = { codebaseIndexEnabled: true, codebaseIndexEmbedderProvider: "ollama" }
		const section = buildVscodeSection(
			proxyOf({
				subtaskContextStopPercent: 75,
				autoCondenseContextPercent: 80,
				customInstructions: "Answer in Polish.",
				alwaysAllowWrite: true,
				allowedCommands: ["git"],
				currentApiConfigName: "glm",
				profileThresholds: { glm: 70 },
				terminalShellIntegrationDisabled: false,
				uiDensity: "compact",
				mode: "architect",
				customModes: [],
				codebaseIndexConfig,
				codebaseIndexModels: { ollama: {} },
			}) as unknown as ContextProxy,
		)

		expect(section).toEqual({
			settings: {
				subtaskContextStopPercent: 75,
				autoCondenseContextPercent: 80,
				customInstructions: "Answer in Polish.",
				codebaseIndexConfig,
			},
			codeIndexSecrets: {},
		})
	})

	it("carries the active embedder's key and Qdrant's, and no other secret", () => {
		const { codeIndexSecrets } = buildVscodeSection(
			proxyOf(
				{ codebaseIndexConfig: { codebaseIndexEmbedderProvider: "openai-compatible" } },
				{
					codebaseIndexOpenAiCompatibleApiKey: "embedder-key",
					codeIndexQdrantApiKey: "qdrant-key",
					codebaseIndexGeminiApiKey: "gemini-key",
					openAiApiKey: "model-key",
				},
			) as unknown as ContextProxy,
		)

		expect(codeIndexSecrets).toEqual({
			codebaseIndexOpenAiCompatibleApiKey: "embedder-key",
			codeIndexQdrantApiKey: "qdrant-key",
		})
	})
})

describe("writeVscodeSection", () => {
	let dir: string
	let file: string

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-settings-mirror-"))
		file = path.join(dir, "settings.json")
	})

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true })
	})

	const read = async () => JSON.parse(await fs.readFile(file, "utf-8"))
	const section = (autoCondenseContextPercent: number) => ({
		settings: { autoCondenseContextPercent },
		codeIndexSecrets: {},
	})

	it("creates a file only its owner can read", async () => {
		await writeVscodeSection(file, section(80))

		expect(await read()).toEqual({ vscode: section(80) })
		if (process.platform !== "win32") {
			expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
		}
	})

	it("reports a broken file without quoting the keys in it and leaves it alone", async () => {
		await fs.writeFile(file, '{ "apiKey": sk-ant-secret }')

		const error = String(await writeVscodeSection(file, section(80)).catch((error: Error) => error))

		expect(error).toContain(`${file} is not valid JSON`)
		expect(error).not.toContain("sk-")
		expect(await fs.readFile(file, "utf-8")).toBe('{ "apiKey": sk-ant-secret }')
	})

	it.each(["[]", "null", "42", '"hello"'])(
		"rejects non-object JSON root %s without overwriting it",
		async (content) => {
			await fs.writeFile(file, content)

			await expect(writeVscodeSection(file, section(80))).rejects.toThrow("root must be a JSON object")
			expect(await fs.readFile(file, "utf-8")).toBe(content)
		},
	)

	it("skips writing when existing vscode section has identical keys in a different order", async () => {
		await fs.writeFile(
			file,
			JSON.stringify({
				vscode: { codeIndexSecrets: {}, settings: { autoCondenseContextPercent: 80 } },
			}),
		)
		const { mtimeMs } = await fs.stat(file)
		await new Promise((resolve) => setTimeout(resolve, 20))
		await writeVscodeSection(file, section(80))
		expect((await fs.stat(file)).mtimeMs).toBe(mtimeMs)
	})

	it("skips writing when only undefined-valued keys or -0/+0 differ", async () => {
		await fs.writeFile(
			file,
			JSON.stringify({
				vscode: { codeIndexSecrets: {}, settings: { autoCondenseContextPercent: 0 } },
			}),
		)
		const { mtimeMs } = await fs.stat(file)
		await new Promise((resolve) => setTimeout(resolve, 20))
		await writeVscodeSection(file, {
			settings: { autoCondenseContextPercent: -0, customInstructions: undefined },
			codeIndexSecrets: {},
		})
		expect((await fs.stat(file)).mtimeMs).toBe(mtimeMs)
	})

	it("replaces only the vscode section and leaves an unchanged file alone", async () => {
		await fs.writeFile(file, JSON.stringify({ provider: "openai", model: "GLM", vscode: section(1) }))

		await writeVscodeSection(file, section(80))
		expect(await read()).toEqual({ provider: "openai", model: "GLM", vscode: section(80) })

		const { mtimeMs } = await fs.stat(file)
		await new Promise((resolve) => setTimeout(resolve, 20))
		await writeVscodeSection(file, section(80))
		expect((await fs.stat(file)).mtimeMs).toBe(mtimeMs)
	})

	it("writes now and after a settings change", async () => {
		const proxy = proxyOf({ subtaskContextStopPercent: 85 })
		const mirror = startCliSettingsMirror(emptyContext(), proxy as unknown as ContextProxy, file)

		try {
			await vi.waitFor(async () =>
				expect((await read()).vscode.settings).toEqual({ subtaskContextStopPercent: 85 }),
			)

			proxy.set("subtaskContextStopPercent", 90)
			await vi.waitFor(
				async () => expect((await read()).vscode.settings).toEqual({ subtaskContextStopPercent: 90 }),
				{ timeout: 3000 },
			)
		} finally {
			mirror.dispose()
		}
	})

	it("refreshes secrets before writing on cross-window secrets.onDidChange", async () => {
		let secretListener: (() => void) | undefined
		const context = {
			secrets: {
				onDidChange: (listener: () => void) => {
					secretListener = listener
					return { dispose: () => {} }
				},
			},
		} as unknown as ExtensionContext
		const refreshSecrets = vi.fn().mockResolvedValue(undefined)
		const getSecret = vi.fn().mockReturnValue(undefined)
		const proxy = {
			...proxyOf({ subtaskContextStopPercent: 85 }),
			getSecret,
			refreshSecrets,
		}
		const mirror = startCliSettingsMirror(context, proxy as unknown as ContextProxy, file)

		try {
			await vi.waitFor(() => expect(secretListener).toBeDefined())
			getSecret.mockClear()
			secretListener!()
			await vi.waitFor(() => expect(refreshSecrets).toHaveBeenCalledTimes(1), { timeout: 3000 })
			expect(refreshSecrets.mock.invocationCallOrder[0]).toBeLessThan(getSecret.mock.invocationCallOrder[0])
		} finally {
			mirror.dispose()
		}
	})
})
