import fs from "fs"
import os from "os"
import path from "path"

import { getConfigDir } from "@/lib/storage/config-dir.js"

import { migrateCliSettings } from "../migrate-cli-settings.js"

vi.mock("@/lib/storage/config-dir.js", () => ({ getConfigDir: vi.fn() }))

let dir: string
const oldPath = () => path.join(dir, "cli-settings.json")
const settingsPath = () => path.join(dir, "settings.json")
const readSettings = () => JSON.parse(fs.readFileSync(settingsPath(), "utf-8"))

function write(file: string, content: object) {
	fs.writeFileSync(file, JSON.stringify(content))
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-migrate-test-"))
	vi.mocked(getConfigDir).mockReturnValue(dir)
})

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true })
})

describe("migrateCliSettings", () => {
	it("moves the CLI keys, turns the connection into the profile cli and keeps the old file as a backup", async () => {
		write(oldPath(), {
			provider: "openai",
			model: "GLM-5.3",
			baseUrl: "http://local/v1",
			apiKey: "1111",
			apiKeyEnv: "LOCAL_KEY",
			reasoningEffort: "high",
			mode: "architect",
			timeZone: "Europe/Warsaw",
			modes: { ask: { model: "x" } },
			models: { "GLM-5.3": {}, "Qwen3.8-4B": {} },
			vscode: { settings: { language: "pl" }, codeIndexSecrets: { codeIndexQdrantApiKey: "q" }, profiles: {} },
		})

		const notices = await migrateCliSettings()

		expect(readSettings()).toEqual({
			mode: "architect",
			timeZone: "Europe/Warsaw",
			vscode: { settings: { language: "pl" }, codeIndexSecrets: { codeIndexQdrantApiKey: "q" } },
			profiles: {
				current: "cli",
				modes: {},
				list: {
					cli: {
						apiProvider: "openai",
						openAiModelId: "GLM-5.3",
						openAiBaseUrl: "http://local/v1",
						openAiApiKey: "1111",
					},
				},
			},
		})
		expect(fs.existsSync(oldPath())).toBe(false)
		expect(fs.existsSync(`${oldPath()}.bak`)).toBe(true)
		if (process.platform !== "win32") {
			expect(fs.statSync(settingsPath()).mode & 0o777).toBe(0o600)
			expect(fs.statSync(`${oldPath()}.bak`).mode & 0o777).toBe(0o600)
		}
		expect(notices).toEqual([
			`Moved ${oldPath()} into ${settingsPath()}; the old file is now ${oldPath()}.bak.`,
			'Its provider, model, baseUrl and apiKey are now the provider profile "cli".',
			"Dropped models (GLM-5.3, Qwen3.8-4B): a model's settings live in its provider profile.",
			"Dropped modes (ask): bind a profile to a mode with /model or in profiles.modes.",
			"Dropped apiKeyEnv (LOCAL_KEY): set the provider's own key variable (for example OPENAI_API_KEY) or put the key in the profile.",
			"Dropped reasoningEffort: set the reasoning effort in the provider profile.",
		])
	})

	it("keeps what settings.json has: its keys, its vscode section and its profiles", async () => {
		const profiles = { current: "main", list: { main: { apiProvider: "anthropic" } } }
		write(settingsPath(), { mode: "code", vscode: { settings: {} }, profiles })
		write(oldPath(), { mode: "ask", oneshot: true, provider: "openai", vscode: { settings: { language: "pl" } } })

		const notices = await migrateCliSettings()

		expect(readSettings()).toEqual({ mode: "code", oneshot: true, vscode: { settings: {} }, profiles })
		expect(notices[1]).toBe(
			"Its provider, model, baseUrl and apiKey were not moved: the provider profiles in the settings file stay as they are.",
		)
	})

	it.each([
		[
			"a model without a provider runs on openrouter, the old default",
			{ model: "m", apiKey: "k" },
			{ apiProvider: "openrouter", openRouterModelId: "m", openRouterApiKey: "k" },
		],
		["the tumble alias is openrouter", { provider: "tumble" }, { apiProvider: "openrouter" }],
	])("%s", async (_case, connection, profile) => {
		write(oldPath(), connection)

		await migrateCliSettings()

		expect(readSettings().profiles.list.cli).toEqual(profile)
	})

	it.each([
		[
			"an unknown provider",
			{ provider: "vscode-lm" },
			'Its provider, model, baseUrl and apiKey were not moved: the CLI does not know provider "vscode-lm".',
		],
		[
			"a base URL the provider has no field for",
			{ provider: "xai", baseUrl: "u" },
			"Its provider, model, baseUrl and apiKey were not moved: Provider 'xai' does not support a base URL.",
		],
		[
			"a key without a provider or model",
			{ apiKey: "k" },
			"Its baseUrl and apiKey were not moved: without a provider or model they name no profile.",
		],
	])("moves no profile for %s and says why", async (_case, connection, notice) => {
		write(oldPath(), connection)

		const notices = await migrateCliSettings()

		expect(readSettings().profiles).toBeUndefined()
		expect(notices[1]).toBe(notice)
	})

	it.each([
		["there is no cli-settings.json", undefined],
		["cli-settings.json has only the vscode section an older extension writes", { vscode: { settings: {} } }],
	])("does nothing when %s", async (_case, old) => {
		if (old) {
			write(oldPath(), old)
		}

		await expect(migrateCliSettings()).resolves.toEqual([])
		expect(fs.existsSync(settingsPath())).toBe(false)
		expect(fs.existsSync(oldPath())).toBe(old !== undefined)
	})
})
