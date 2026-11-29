// npx vitest run core/webview/__tests__/ClineProvider.cliSessionStart.spec.ts
//
// The CLI starts a session on the profiles of ~/.roo/settings.json (a temp file per spec file, see
// vitest.setup.ts), or on a provider override that the file never sees.

import fs from "fs/promises"
import os from "os"
import path from "path"

import { TelemetryService } from "@tumble-code/telemetry"
import type { ProviderSettings } from "@tumble-code/types"

import { ContextProxy } from "../../config/ContextProxy"
import { SETTINGS_PATH } from "../../config/profilesFile"
import { webviewMessageHandler } from "../webviewMessageHandler"
import { createMockContext, createTestProvider } from "./helpers/providerHarness"

vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: vi.fn().mockImplementation(function () {
		return { initializeFilePaths: vi.fn(), dispose: vi.fn() }
	}),
}))

const architect = { apiProvider: "openai", openAiModelId: "architect-model" }
const fallback = { apiProvider: "anthropic", apiModelId: "claude-sonnet-4-6" }
const modes = { architect: "architect-profile", debug: "deleted-profile" }

const override: ProviderSettings = { apiProvider: "openai", openAiModelId: "flag-model" }
const secondOverride: ProviderSettings = { apiProvider: "openai", openAiModelId: "slash-model-pick" }

const twoProfiles = {
	"default-profile": { id: "default-id", ...fallback },
	"architect-profile": { id: "architect-id", ...architect },
}

/** Seeds the settings file and builds a provider whose VS Code state names "architect-profile" as current. */
async function providerOn(current: string, list: Record<string, object> = twoProfiles) {
	await fs.writeFile(SETTINGS_PATH, JSON.stringify({ profiles: { current, modes, list } }))
	const context = createMockContext({ mode: "code", currentApiConfigName: "architect-profile" })
	Object.assign(context, { globalStorageUri: { fsPath: storage } })
	const contextProxy = new ContextProxy(context)
	await contextProxy.initialize()
	return createTestProvider(context, "sidebar", contextProxy)
}

const readFile = () => fs.readFile(SETTINGS_PATH, "utf-8")

let storage: string

beforeAll(async () => {
	TelemetryService.createInstance([])
	storage = await fs.mkdtemp(path.join(os.tmpdir(), "cli-session-start-"))
})

afterAll(async () => {
	await fs.rm(storage, { recursive: true, force: true })
})

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("ClineProvider.startCliSession", () => {
	describe("without an override", () => {
		it.each([
			["a mode bound to a usable profile runs it", "architect", "architect-profile", architect],
			["an unbound mode runs the file's current profile", "ask", "default-profile", fallback],
			["a binding to a deleted profile falls back to the current one", "debug", "default-profile", fallback],
		])("%s and binds nothing", async (_name, mode, profile, settings) => {
			const provider = await providerOn("default-profile")

			await provider.startCliSession(mode, undefined)

			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe(profile)
			expect(provider.contextProxy.getProviderSettings()).toMatchObject(settings)
			expect(JSON.parse(await readFile()).profiles.modes).toEqual(modes)
		})
	})

	describe("with an override", () => {
		/** A provider whose current task records the settings its handler is rebuilt with. */
		async function providerWithTask() {
			const provider = await providerOn("default-profile")
			const task = { taskId: "t1", emit: vi.fn(), setTaskMode: vi.fn(), updateApiConfiguration: vi.fn() }
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(task as never)
			return { provider, rebuilds: task.updateApiConfiguration.mock.calls }
		}

		it("runs every mode on it and leaves the file untouched", async () => {
			const { provider, rebuilds } = await providerWithTask()
			const before = await readFile()

			await provider.startCliSession("code", override)
			await provider.handleModeSwitch("architect")

			expect(provider.contextProxy.getProviderSettings()).toEqual(override)
			expect(rebuilds).toEqual([[override], [override]])
			expect(await readFile()).toBe(before)
		})

		it("sent again, replaces the first one and the current task's handler", async () => {
			const { provider, rebuilds } = await providerWithTask()

			await provider.startCliSession("code", override)
			await provider.startCliSession("code", secondOverride)

			expect(provider.contextProxy.getProviderSettings()).toEqual(secondOverride)
			expect(rebuilds).toEqual([[override], [secondOverride]])
		})
	})

	it.each([
		[
			"with the error when the current profile does not exist",
			"deleted-profile",
			expect.stringContaining("not found"),
		],
		["without text on success", "default-profile", undefined],
	])("the cliSessionStart message replies %s", async (_name, current, text) => {
		const provider = await providerOn(current)
		const post = vi.spyOn(provider, "postMessageToWebview")

		await webviewMessageHandler(provider, { type: "cliSessionStart", text: "ask" })

		expect(post).toHaveBeenCalledWith({ type: "cliSessionStarted", text })
	})

	it("the cliSwitchProfile message runs the profile, binds it to the current mode and then replies", async () => {
		const provider = await providerOn("default-profile")
		const post = vi.spyOn(provider, "postMessageToWebview")

		await webviewMessageHandler(provider, { type: "cliSwitchProfile", text: "architect-profile" })

		expect(provider.contextProxy.getProviderSettings()).toMatchObject(architect)
		expect(JSON.parse(await readFile()).profiles.modes.code).toBe("architect-profile")
		expect(post).toHaveBeenCalledWith({ type: "cliSessionStarted", text: undefined })
	})

	// The only profile has no key while the live settings carry one (a flag or env key in the CLI).
	it.each([
		["VS Code saves the live settings into the only profile", "", true],
		["the CLI writes no profile", "1", false],
	])("on webviewDidLaunch %s", async (_name, runtime, saved) => {
		vi.stubEnv("ROO_CLI_RUNTIME", runtime)
		const provider = await providerOn("architect-profile", {
			"architect-profile": { id: "architect-id", apiProvider: "openai" },
		})
		await provider.contextProxy.setProviderSettings({ apiProvider: "openai", openAiApiKey: "sk-session" })
		const post = vi.spyOn(provider, "postMessageToWebview")

		await webviewMessageHandler(provider, { type: "webviewDidLaunch" })

		await vi.waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "listApiConfig" })))
		expect((await readFile()).includes("sk-session")).toBe(saved)
	})
})
