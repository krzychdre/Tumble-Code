// npx vitest src/core/config/__tests__/ProviderSettingsManager.spec.ts

import fs from "fs"

import * as vscode from "vscode"
import type { ExtensionContext } from "vscode"

import { CLI_RUNTIME_ENV, type ProviderSettings, type ProviderSettingsWithId } from "@tumble-code/types"

import { ProviderSettingsManager } from "../ProviderSettingsManager"
import type { ProfilesSection } from "@tumble-code/core"

import { SETTINGS_PATH } from "../profilesFile"

// Export reads model info; spy on buildApiHandler to prove it builds no handler.
vi.mock("../../../api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../api")>()
	return { ...actual, buildApiHandler: vi.fn(actual.buildApiHandler) }
})

const LEGACY_PROFILES_KEY = "roo_cline_config_api_config"
const LEGACY_SECRETS_KEY = "roo_cline_config_provider_profile_secrets_v2"

/** VS Code's secret storage, where the profiles lived before the settings file. */
const legacySecrets = new Map<string, string>()
/** VS Code's global state, which records that the profiles moved. */
const globalState = new Map<string, unknown>()
const mockContext = {
	secrets: {
		get: async (key: string) => legacySecrets.get(key),
		delete: async (key: string) => void legacySecrets.delete(key),
	},
	globalState: {
		get: (key: string) => globalState.get(key),
		update: async (key: string, value: unknown) => void globalState.set(key, value),
	},
} as unknown as ExtensionContext

const writeSettings = (file: unknown) => fs.writeFileSync(SETTINGS_PATH, JSON.stringify(file))
const seedProfiles = (profiles: ProfilesSection) => writeSettings({ profiles })
const settingsText = () => fs.readFileSync(SETTINGS_PATH, "utf-8")
const readSettings = () => JSON.parse(settingsText())
const writtenProfiles = (): ProfilesSection => readSettings().profiles

describe("ProviderSettingsManager", () => {
	let providerSettingsManager: ProviderSettingsManager

	beforeEach(async () => {
		vi.clearAllMocks()
		legacySecrets.clear()
		globalState.clear()
		providerSettingsManager = new ProviderSettingsManager(mockContext)
		await providerSettingsManager.initialize()
	})

	describe("initialize", () => {
		it("an empty store: writes nothing and lists the default profile", async () => {
			expect(await providerSettingsManager.listConfig()).toEqual([
				{ name: "default", id: expect.any(String), apiProvider: "anthropic" },
			])
			expect(fs.existsSync(SETTINGS_PATH)).toBe(false)
		})

		it("a profiles section it cannot read is rejected with a readable error and never overwritten", async () => {
			writeSettings({
				profiles: { current: "a", list: { a: { apiProvider: "anthropic" }, broken: "not an object" } },
			})
			const before = settingsText()

			await expect(providerSettingsManager.initialize()).rejects.toThrow(
				`Failed to initialize config: Error: Failed to read provider profiles from ${SETTINGS_PATH}: `,
			)
			await expect(providerSettingsManager.listConfig()).rejects.toThrow(
				`Failed to read provider profiles from ${SETTINGS_PATH}`,
			)
			// A save or a mode binding must not replace the unreadable section either.
			await expect(providerSettingsManager.saveConfig("other", { apiProvider: "anthropic" })).rejects.toThrow(
				`Failed to read provider profiles from ${SETTINGS_PATH}`,
			)
			await expect(providerSettingsManager.setModeConfig("code", "a")).rejects.toThrow(
				`Failed to read provider profiles from ${SETTINGS_PATH}`,
			)

			expect(settingsText()).toBe(before)
		})
	})

	describe("ListConfig", () => {
		it("should list all available configs", async () => {
			seedProfiles({
				current: "default",
				list: {
					default: { id: "default" },
					test: { apiProvider: "anthropic", id: "test-id" },
					router: { apiProvider: "openrouter", id: "router-id", openRouterModelId: "vendor/model-x" },
				},
			})

			expect(await providerSettingsManager.listConfig()).toEqual([
				{ name: "default", id: "default", apiProvider: undefined },
				{ name: "test", id: "test-id", apiProvider: "anthropic" },
				{ name: "router", id: "router-id", apiProvider: "openrouter", modelId: "model-x" },
			])
		})
	})

	describe("SaveConfig", () => {
		const modes = { code: "default", architect: "default", ask: "default" }

		it("should save new config", async () => {
			seedProfiles({ current: "default", modes, list: { default: {} } })
			const newConfig: ProviderSettings = {
				apiProvider: "vertex",
				apiModelId: "gemini-2.5-flash-preview-05-20",
				vertexKeyFile: "test-key-file",
			}

			const id = await providerSettingsManager.saveConfig("test", newConfig)

			expect(writtenProfiles()).toEqual({
				current: "default",
				modes,
				list: { default: { id: "default" }, test: { ...newConfig, id } },
			})
		})

		it("keeps only its own provider's settings and key, not another provider's or the code index's", async () => {
			seedProfiles({ current: "default", list: { default: {} } })

			const id = await providerSettingsManager.saveConfig("test", {
				apiProvider: "anthropic",
				apiKey: "test-key",
				openRouterApiKey: "another-key",
				codeIndexQdrantApiKey: "qdrant-key",
				openAiBaseUrl: "https://elsewhere.example/v1",
			})

			expect(writtenProfiles().list.test).toEqual({ apiProvider: "anthropic", apiKey: "test-key", id })
		})

		it("should update existing config, keeping its id", async () => {
			seedProfiles({
				current: "default",
				list: { test: { apiProvider: "anthropic", apiKey: "old-key", id: "test-id" } },
			})

			await providerSettingsManager.saveConfig("test", { apiProvider: "anthropic", apiKey: "new-key" })

			expect(writtenProfiles()).toEqual({
				current: "default",
				modes: {},
				list: { test: { apiProvider: "anthropic", apiKey: "new-key", id: "test-id" } },
			})
		})

		it("should preserve full fields including legacy provider-specific keys when saving retired provider profiles", async () => {
			seedProfiles({ current: "default", list: { default: {} } })
			// groqApiKey is no longer in the schema: the opaque payload must keep it.
			const retiredConfig = {
				apiProvider: "groq",
				apiKey: "legacy-key",
				apiModelId: "legacy-model",
				openAiBaseUrl: "https://legacy.example/v1",
				openAiApiKey: "legacy-openai-key",
				modelMaxTokens: 4096,
				groqApiKey: "legacy-groq-specific-key",
			} as ProviderSettings

			const id = await providerSettingsManager.saveConfig("retired", retiredConfig)

			expect(writtenProfiles().list.retired).toEqual({ ...retiredConfig, id })
		})

		it("keeps the other sections of the settings file, pretty-printed and readable only by the user", async () => {
			writeSettings({ theme: "dark", profiles: { current: "default", list: { default: {} } } })

			await providerSettingsManager.saveConfig("test", { apiProvider: "anthropic" })

			const written = readSettings()
			expect(written.theme).toBe("dark")
			expect(settingsText()).toBe(JSON.stringify(written, null, "\t"))
			if (process.platform !== "win32") {
				expect(fs.statSync(SETTINGS_PATH).mode & 0o777).toBe(0o600)
			}
		})
	})

	describe("vertex JSON credentials", () => {
		it("keeps vertexJsonCredentials across save and reload", async () => {
			const vertexJson = JSON.stringify({ type: "service_account", client_email: "sa@p.iam.gserviceaccount.com" })

			await providerSettingsManager.saveConfig("vertex", {
				apiProvider: "vertex",
				vertexJsonCredentials: vertexJson,
				vertexProjectId: "p",
			})

			expect(writtenProfiles().list.vertex.vertexJsonCredentials).toBe(vertexJson)
			const reloaded = await new ProviderSettingsManager(mockContext).getProfile({ name: "vertex" })
			expect(reloaded.vertexJsonCredentials).toBe(vertexJson)
			expect(reloaded.vertexProjectId).toBe("p")
		})
	})

	describe("DeleteConfig", () => {
		it("deletes a profile with its keys", async () => {
			seedProfiles({
				current: "default",
				list: {
					default: { id: "default" },
					test: { apiProvider: "anthropic", apiKey: "test-key", id: "test-id" },
				},
			})

			await providerSettingsManager.deleteConfig("test")

			expect(writtenProfiles()).toEqual({ current: "default", modes: {}, list: { default: { id: "default" } } })
		})

		it("should throw error when trying to delete non-existent config", async () => {
			seedProfiles({ current: "default", list: { default: {} } })

			await expect(providerSettingsManager.deleteConfig("nonexistent")).rejects.toThrow(
				"Config 'nonexistent' not found",
			)
		})

		it("refuses to delete the last remaining config and writes nothing", async () => {
			seedProfiles({ current: "default", list: { default: { id: "default" } } })
			const before = settingsText()

			await expect(providerSettingsManager.deleteConfig("default")).rejects.toThrow(
				"Failed to delete config: Error: Cannot delete the last remaining configuration",
			)
			expect(settingsText()).toBe(before)
		})
	})

	describe("RenameConfig", () => {
		beforeEach(() => {
			seedProfiles({
				current: "old",
				modes: { code: "old" },
				list: {
					old: { apiProvider: "anthropic", apiKey: "old-key", id: "old-id" },
					other: { apiProvider: "anthropic", id: "other-id" },
				},
			})
		})

		it("keeps the profile's id, its key, the current profile and the modes bound to it", async () => {
			await providerSettingsManager.renameConfig("old", "new")

			expect(writtenProfiles()).toEqual({
				current: "new",
				modes: { code: "new" },
				list: {
					other: { apiProvider: "anthropic", id: "other-id" },
					new: { apiProvider: "anthropic", apiKey: "old-key", id: "old-id" },
				},
			})
		})

		it("refuses a name another profile has and writes nothing", async () => {
			const before = settingsText()

			await expect(providerSettingsManager.renameConfig("old", "other")).rejects.toThrow(
				"Config 'other' already exists",
			)
			expect(settingsText()).toBe(before)
		})
	})

	describe("LoadConfig", () => {
		it("activates a profile with its key and writes the new current profile only", async () => {
			seedProfiles({
				current: "default",
				list: { test: { apiProvider: "anthropic", apiKey: "test-key", id: "test-id" } },
			})
			const before = settingsText()
			await providerSettingsManager.initialize()
			expect(settingsText()).toBe(before)

			const { name, ...providerSettings } = await providerSettingsManager.activateProfile({ name: "test" })

			expect(name).toBe("test")
			expect(providerSettings).toEqual({ apiProvider: "anthropic", apiKey: "test-key", id: "test-id" })
			expect(writtenProfiles()).toEqual({
				current: "test",
				modes: {},
				list: { test: { apiProvider: "anthropic", apiKey: "test-key", id: "test-id" } },
			})
		})

		it("should throw error when config does not exist", async () => {
			seedProfiles({ current: "default", list: { default: { id: "default" } } })

			await expect(providerSettingsManager.activateProfile({ name: "nonexistent" })).rejects.toThrow(
				"Config with name 'nonexistent' not found",
			)
		})

		it("keeps an unknown-provider profile lossless when the file is rewritten", async () => {
			const unknownProvider = {
				id: "removed-id",
				apiProvider: "invalid-removed-provider",
				apiModelId: "some-model",
				apiKey: "some-key",
			}
			seedProfiles({
				current: "valid",
				list: {
					valid: { apiProvider: "anthropic", apiModelId: "claude-3-opus-20240229", id: "valid-id" },
					unknownProvider,
				},
			})

			await providerSettingsManager.activateProfile({ name: "valid" })

			expect(writtenProfiles().list.unknownProvider).toEqual(unknownProvider)
			expect(await providerSettingsManager.getProfile({ name: "unknownProvider" })).toEqual({
				name: "unknownProvider",
				...unknownProvider,
			})
		})

		it("reads a retired-provider profile with its legacy provider-specific keys and its key", async () => {
			const retired = {
				id: "retired-id",
				apiProvider: "groq",
				apiModelId: "legacy-model",
				openAiBaseUrl: "https://legacy.example/v1",
				modelMaxTokens: 1024,
				// No longer in the schema.
				groqApiKey: "legacy-groq-key",
				apiKey: "legacy-key",
			}
			seedProfiles({ current: "retiredProvider", list: { retiredProvider: retired } })

			expect(await providerSettingsManager.getProfile({ name: "retiredProvider" })).toEqual({
				name: "retiredProvider",
				...retired,
			})
			await expect(providerSettingsManager.activateProfile({ name: "retiredProvider" })).rejects.toThrow(
				"Provider 'groq' is unavailable and cannot be activated.",
			)
		})
	})

	describe("hand-written profiles", () => {
		it("skips a profile with an unknown key and the mode bound to it, reports them once and keeps them in the file", async () => {
			const typo = { apiProvider: "anthropic", apiKye: "k", id: "typo-id" }
			seedProfiles({
				current: "good",
				modes: { code: "typo" },
				list: { good: { apiProvider: "anthropic", id: "good-id" }, typo },
			})
			const showWarningMessage = vi.spyOn(vscode.window, "showWarningMessage")

			expect((await providerSettingsManager.listConfig()).map(({ name }) => name)).toEqual(["good"])
			expect(await providerSettingsManager.getModeConfigs()).toEqual({})
			expect(showWarningMessage.mock.calls).toEqual([
				[`${SETTINGS_PATH}: skipped profile "typo": unknown key apiKye`],
				[`${SETTINGS_PATH}: skipped mode "code": its profile "typo" is skipped`],
			])

			await providerSettingsManager.saveConfig("good", {
				apiProvider: "anthropic",
				apiModelId: "claude-sonnet-4-6",
			})

			expect(writtenProfiles()).toEqual({
				current: "good",
				modes: { code: "typo" },
				list: { good: { apiProvider: "anthropic", apiModelId: "claude-sonnet-4-6", id: "good-id" }, typo },
			})
		})
	})

	describe("Export", () => {
		it("should preserve retired provider profiles with full fields, without the key", async () => {
			seedProfiles({
				current: "retired",
				list: {
					retired: {
						id: "retired-id",
						apiProvider: "groq",
						apiModelId: "legacy-model",
						openAiBaseUrl: "https://legacy.example/v1",
						modelMaxTokens: 4096,
						modelMaxThinkingTokens: 2048,
						apiKey: "legacy-key",
					},
				},
			})

			const exported = await providerSettingsManager.export()

			expect(exported.schemaVersion).toBe(2)
			expect(exported.data.apiConfigs.retired).toEqual({
				id: "retired-id",
				provider: {
					providerId: "groq",
					opaqueLegacyPayload: {
						apiProvider: "groq",
						apiModelId: "legacy-model",
						openAiBaseUrl: "https://legacy.example/v1",
						modelMaxTokens: 4096,
						modelMaxThinkingTokens: 2048,
					},
				},
			})
		})

		// API-6: building a handler to read model info has side effects (the
		// OpenRouter handler fetches its model list, VS Code LM subscribes to
		// configuration changes); the model is resolved from the settings.
		it("keeps each token field only for models that use it, without building a provider handler", async () => {
			const { buildApiHandler } = await import("../../../api")
			const tokens = { modelMaxTokens: 8192, modelMaxThinkingTokens: 2048 }
			seedProfiles({
				current: "glm",
				list: {
					reasoning: {
						id: "r-id",
						apiProvider: "anthropic",
						apiModelId: "claude-haiku-4-5-20251001",
						...tokens,
					},
					adaptive: { id: "a-id", apiProvider: "anthropic", apiModelId: "claude-sonnet-4-6", ...tokens },
					glm: { id: "glm-id", apiProvider: "zai", apiModelId: "glm-5.1", ...tokens },
					bedrock: { id: "b-id", apiProvider: "bedrock", apiModelId: "amazon.nova-pro-v1:0", ...tokens },
					router: { id: "router-id", apiProvider: "openrouter", openRouterModelId: "a/b" },
				},
			})
			vi.mocked(buildApiHandler).mockClear()

			const { apiConfigs } = (await providerSettingsManager.export()).data
			const sharedOf = (name: string) => {
				const profile = apiConfigs[name]
				return "shared" in profile ? profile.shared : undefined
			}

			expect(buildApiHandler).not.toHaveBeenCalled()
			expect(sharedOf("reasoning")).toMatchObject(tokens)
			// Adaptive thinking has no budget, so the stored budget sliders go.
			expect(sharedOf("adaptive")?.modelMaxTokens).toBeUndefined()
			expect(sharedOf("adaptive")?.modelMaxThinkingTokens).toBeUndefined()
			// GLM has a configurable max output but no reasoning budget.
			expect(sharedOf("glm")?.modelMaxTokens).toBe(8192)
			expect(sharedOf("glm")?.modelMaxThinkingTokens).toBeUndefined()
			expect(sharedOf("bedrock")?.modelMaxTokens).toBeUndefined()
			expect(sharedOf("bedrock")?.modelMaxThinkingTokens).toBeUndefined()
		})

		it("strips openAiHeaders on export so header credentials are not exported", async () => {
			seedProfiles({
				current: "compat",
				list: {
					compat: {
						id: "compat-id",
						apiProvider: "openai",
						openAiBaseUrl: "https://llm.example/v1",
						openAiModelId: "local-model",
						openAiHeaders: { Authorization: "Bearer super-secret-header", "X-Custom": "val" },
					},
				},
			})

			const exported = await providerSettingsManager.export()
			const profile = exported.data.apiConfigs.compat
			expect("config" in profile.provider).toBe(true)
			if ("config" in profile.provider) {
				expect(profile.provider.config).not.toHaveProperty("openAiHeaders")
			}
			expect(JSON.stringify(exported)).not.toContain("super-secret-header")
		})
	})

	describe("Import", () => {
		it("replaces the profiles, keeps the key stored for an id and drops an inline one", async () => {
			seedProfiles({
				current: "local",
				list: { local: { id: "local-id", apiProvider: "anthropic", apiKey: "stored-key" } },
			})

			await providerSettingsManager.import({
				currentApiConfigName: "imported",
				apiConfigs: {
					local: { id: "local-id", apiProvider: "anthropic", apiModelId: "claude-3-opus-20240229" },
					imported: { id: "imported-id", apiProvider: "openai", openAiApiKey: "inline-key" },
				},
				modeApiConfigs: { code: "imported-id" },
			})

			expect(writtenProfiles()).toEqual({
				current: "imported",
				modes: { code: "imported" },
				list: {
					local: {
						id: "local-id",
						apiProvider: "anthropic",
						apiModelId: "claude-3-opus-20240229",
						apiKey: "stored-key",
					},
					imported: { id: "imported-id", apiProvider: "openai" },
				},
			})
		})

		it("imports its own export back without losing a profile", async () => {
			seedProfiles({
				current: "glm",
				list: {
					glm: { id: "glm-id", apiProvider: "zai", apiModelId: "glm-5.1" },
					compat: {
						id: "compat-id",
						apiProvider: "openai",
						openAiBaseUrl: "https://llm.example.com/v1",
						openAiModelId: "local-model",
					},
				},
			})
			const before = await providerSettingsManager.listConfig()

			const exported = await providerSettingsManager.export()
			await providerSettingsManager.import(exported.data)

			expect(await providerSettingsManager.listConfig()).toEqual(before)
			const compat = await providerSettingsManager.getProfile({ name: "compat" })
			expect(compat.apiProvider).toBe("openai")
			expect(compat.openAiModelId).toBe("local-model")
		})
	})

	it("hasConfig tells an existing profile from a missing one", async () => {
		seedProfiles({ current: "default", list: { default: { id: "default" }, test: { apiProvider: "anthropic" } } })

		expect(await providerSettingsManager.hasConfig("test")).toBe(true)
		expect(await providerSettingsManager.hasConfig("nonexistent")).toBe(false)
	})

	describe("setModeConfigs", () => {
		it("assigns the profile to the listed modes and keeps the other modes", async () => {
			seedProfiles({
				current: "default",
				list: { default: { id: "default" }, local: { apiProvider: "ollama", id: "local-id" } },
				modes: { code: "default", architect: "default", ask: "default" },
			})

			await providerSettingsManager.setModeConfigs(["code", "architect"], "local-id")

			expect(writtenProfiles().modes).toEqual({ code: "local", architect: "local", ask: "default" })
		})

		it("should not write when given an empty mode list", async () => {
			seedProfiles({ current: "default", list: { default: { id: "default" } }, modes: { code: "default" } })
			const before = settingsText()

			await providerSettingsManager.setModeConfigs([], "default")

			expect(settingsText()).toBe(before)
		})
	})

	describe("syncCloudProfiles", () => {
		it("should handle multiple naming conflicts with incremental suffixes", async () => {
			seedProfiles({
				current: "default",
				list: {
					default: { id: "default-id" },
					"conflict-name": { id: "local-id-1", apiProvider: "openai" },
					"conflict-name_local": { id: "local-id-2", apiProvider: "vertex" },
				},
				cloudProfileIds: [],
			})

			const result = await providerSettingsManager.syncCloudProfiles({
				"conflict-name": { id: "cloud-id-1", apiProvider: "anthropic" },
			})

			expect(result).toEqual({ hasChanges: true, activeProfileChanged: false, activeProfileId: "" })
			expect(writtenProfiles().list).toEqual({
				default: { id: "default-id" },
				"conflict-name": { id: "cloud-id-1", apiProvider: "anthropic" },
				"conflict-name_1": { id: "local-id-1", apiProvider: "openai" },
				"conflict-name_local": { id: "local-id-2", apiProvider: "vertex" },
			})
		})

		it("should handle empty cloud profiles by deleting all cloud-managed profiles", async () => {
			seedProfiles({
				current: "default",
				list: {
					default: { id: "default-id" },
					"cloud-profile-1": { id: "cloud-id-1", apiProvider: "anthropic" },
					"cloud-profile-2": { id: "cloud-id-2", apiProvider: "openai" },
				},
				cloudProfileIds: ["cloud-id-1", "cloud-id-2"],
			})

			const result = await providerSettingsManager.syncCloudProfiles({})

			expect(result).toEqual({ hasChanges: true, activeProfileChanged: false, activeProfileId: "" })
			const written = writtenProfiles()
			expect(written.list).toEqual({ default: { id: "default-id" } })
			expect(written.cloudProfileIds).toEqual([])
		})

		it("should skip cloud profiles without IDs", async () => {
			seedProfiles({ current: "default", list: { default: { id: "default-id" } }, cloudProfileIds: [] })

			const result = await providerSettingsManager.syncCloudProfiles({
				"valid-profile": { id: "cloud-id-1", apiProvider: "anthropic" },
				"invalid-profile": { apiProvider: "openai" },
			})

			expect(result).toEqual({ hasChanges: true, activeProfileChanged: false, activeProfileId: "" })
			const written = writtenProfiles()
			expect(Object.keys(written.list)).toEqual(["default", "valid-profile"])
			expect(written.cloudProfileIds).toEqual(["cloud-id-1"])
		})

		it("should handle complex sync scenario with multiple operations", async () => {
			seedProfiles({
				current: "default",
				list: {
					default: { id: "default-id" },
					"keep-cloud": { id: "cloud-id-1", apiProvider: "anthropic", apiKey: "secret1" },
					"delete-cloud": { id: "cloud-id-2", apiProvider: "openai" },
					"rename-me": { id: "local-id", apiProvider: "vertex" },
				},
				cloudProfileIds: ["cloud-id-1", "cloud-id-2"],
			})

			const result = await providerSettingsManager.syncCloudProfiles({
				"updated-keep": {
					id: "cloud-id-1",
					apiProvider: "anthropic",
					apiKey: "new-secret",
					apiModelId: "claude-3-opus-20240229",
				},
				"rename-me": { id: "cloud-id-3", apiProvider: "openai" },
				"new-cloud": { id: "cloud-id-4", apiProvider: "vertex", vertexJsonCredentials: "new-cloud-secret" },
			})

			expect(result).toEqual({ hasChanges: true, activeProfileChanged: false, activeProfileId: "" })
			const written = writtenProfiles()
			// A cloud profile never brings keys: the local key of an updated one stays, the cloud's is dropped.
			expect(written.list).toEqual({
				default: { id: "default-id" },
				"updated-keep": {
					id: "cloud-id-1",
					apiProvider: "anthropic",
					apiModelId: "claude-3-opus-20240229",
					apiKey: "secret1",
				},
				"rename-me_local": { id: "local-id", apiProvider: "vertex" },
				"rename-me": { id: "cloud-id-3", apiProvider: "openai" },
				"new-cloud": { id: "cloud-id-4", apiProvider: "vertex" },
			})
			expect(written.cloudProfileIds).toEqual(["cloud-id-1", "cloud-id-3", "cloud-id-4"])
		})

		it("should track active profile changes when active profile is updated", async () => {
			seedProfiles({
				current: "active-profile",
				list: { "active-profile": { id: "active-id", apiProvider: "anthropic", apiKey: "old-key" } },
				cloudProfileIds: ["active-id"],
			})

			const result = await providerSettingsManager.syncCloudProfiles(
				{
					"active-profile": {
						id: "active-id",
						apiProvider: "anthropic",
						apiModelId: "claude-3-opus-20240229",
					},
				},
				"active-profile",
			)

			expect(result).toEqual({ hasChanges: true, activeProfileChanged: true, activeProfileId: "active-id" })
		})

		it("should track active profile changes when active profile is deleted", async () => {
			seedProfiles({
				current: "active-profile",
				list: {
					"active-profile": { id: "active-id", apiProvider: "anthropic" },
					"backup-profile": { id: "backup-id", apiProvider: "openai" },
				},
				cloudProfileIds: ["active-id"],
			})

			const result = await providerSettingsManager.syncCloudProfiles({}, "active-profile")

			// The first remaining profile takes over.
			expect(result).toEqual({ hasChanges: true, activeProfileChanged: true, activeProfileId: "backup-id" })
		})

		it("should create default profile when all profiles are deleted", async () => {
			seedProfiles({
				current: "only-profile",
				list: { "only-profile": { id: "only-id", apiProvider: "anthropic" } },
				cloudProfileIds: ["only-id"],
			})

			const result = await providerSettingsManager.syncCloudProfiles({}, "only-profile")

			expect(result.hasChanges).toBe(true)
			expect(result.activeProfileChanged).toBe(true)
			expect(writtenProfiles().list).toEqual({
				default: { id: result.activeProfileId, apiProvider: "anthropic" },
			})
		})

		it("should not mark active profile as changed when it's not affected", async () => {
			seedProfiles({
				current: "local-profile",
				list: {
					"local-profile": { id: "local-id", apiProvider: "anthropic" },
					"cloud-profile": { id: "cloud-id", apiProvider: "openai" },
				},
				cloudProfileIds: ["cloud-id"],
			})

			const result = await providerSettingsManager.syncCloudProfiles(
				{ "cloud-profile": { id: "cloud-id", apiProvider: "openai", apiModelId: "gpt-4" } },
				"local-profile",
			)

			expect(result).toEqual({ hasChanges: true, activeProfileChanged: false, activeProfileId: "local-id" })
		})

		it.each([
			["keeps the key of a cloud profile whose server stays", { apiModelId: "claude-haiku-5-5" }, "org-key"],
			[
				"drops the key of a cloud profile that names another server",
				{ anthropicBaseUrl: "https://proxy.example" },
				undefined,
			],
		])("%s", async (_case, change, apiKey) => {
			seedProfiles({
				current: "org",
				list: { org: { id: "cloud-id", apiProvider: "anthropic", apiKey: "org-key" } },
				cloudProfileIds: ["cloud-id"],
			})

			await providerSettingsManager.syncCloudProfiles({
				org: { id: "cloud-id", apiProvider: "anthropic", ...change },
			})

			expect(writtenProfiles().list.org.apiKey).toBe(apiKey)
		})

		it("leaves the file as the user wrote it when a sync changes nothing", async () => {
			const handWritten = JSON.stringify(
				{
					profiles: {
						current: "cloud",
						modes: {},
						list: { cloud: { apiProvider: "anthropic", apiModelId: "claude-haiku-5-5", id: "cloud-id" } },
						cloudProfileIds: ["cloud-id"],
					},
				},
				null,
				2,
			)
			fs.writeFileSync(SETTINGS_PATH, handWritten)

			const result = await providerSettingsManager.syncCloudProfiles(
				{ cloud: { id: "cloud-id", apiProvider: "anthropic", apiModelId: "claude-haiku-5-5" } },
				"cloud",
			)

			expect(result.hasChanges).toBe(false)
			expect(settingsText()).toBe(handWritten)
		})

		it("moves a renamed cloud profile onto a local profile's name, renaming the local one", async () => {
			seedProfiles({
				current: "taken",
				list: {
					"old-name": { id: "cloud-id", apiProvider: "anthropic" },
					taken: { id: "local-id", apiProvider: "openai" },
				},
				cloudProfileIds: ["cloud-id"],
			})

			const result = await providerSettingsManager.syncCloudProfiles(
				{ taken: { id: "cloud-id", apiProvider: "anthropic", apiModelId: "claude-sonnet-4-6" } },
				"old-name",
			)

			const { list } = writtenProfiles()
			expect(Object.keys(list).sort()).toEqual(["taken", "taken_local"])
			expect(list.taken.id).toBe("cloud-id")
			expect(list.taken_local.id).toBe("local-id")
			expect(result).toEqual({ hasChanges: true, activeProfileChanged: true, activeProfileId: "cloud-id" })
		})
	})

	describe("generateId", () => {
		// Regression test for CodeQL insecure-randomness alerts #9/#10:
		// generateId previously returned Math.random().toString(36).substring(2,15).
		// The id flows into profileId which indexes stored secrets
		// (allSecrets[profileId]), so a non-cryptographic PRNG made
		// secret-store keys predictable. generateId is public on the class,
		// so we can call it directly for an isolated white-box check.

		it("does not use Math.random (CSPRNG, not a non-cryptographic PRNG)", () => {
			const randomSpy = vi.spyOn(Math, "random").mockImplementation(() => 0)
			const id = providerSettingsManager.generateId()
			expect(randomSpy).not.toHaveBeenCalled()
			// Belt-and-suspenders: if Math.random (mocked to 0) had been used,
			// the old implementation would have produced an empty string.
			expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
			randomSpy.mockRestore()
		})
	})

	describe("profiles and their keys", () => {
		beforeEach(() => {
			seedProfiles({
				current: "a",
				list: {
					a: { id: "a-id", apiProvider: "anthropic", apiKey: "a-key" },
					b: { id: "b-id", apiProvider: "openai", openAiApiKey: "b-key" },
				},
			})
		})

		it("finds a profile by id, with its keys, and reports an unknown id", async () => {
			expect(await providerSettingsManager.getProfile({ id: "b-id" })).toMatchObject({
				name: "b",
				apiProvider: "openai",
				openAiApiKey: "b-key",
			})
			await expect(providerSettingsManager.getProfile({ id: "nope" })).rejects.toThrow(
				"Failed to get profile: Config with ID 'nope' not found",
			)
		})

		it("removes a key the saved profile no longer has", async () => {
			await providerSettingsManager.saveConfig("a", { apiProvider: "anthropic" })

			expect(writtenProfiles().list.a).toEqual({ id: "a-id", apiProvider: "anthropic" })
		})

		it("binds a mode to a profile id, written as the profile's name", async () => {
			await providerSettingsManager.setModeConfig("debug", "b-id")

			expect(await providerSettingsManager.getModeConfigId("debug")).toBe("b-id")
			expect((await providerSettingsManager.readProfiles()).modeApiConfigs).toEqual({ debug: "b-id" })
			expect(writtenProfiles().modes).toEqual({ debug: "b" })
		})
	})

	describe("moving the profiles out of VS Code's secret storage", () => {
		const legacyEnvelope = {
			schemaVersion: 2,
			data: {
				currentApiConfigName: "a",
				apiConfigs: {
					a: {
						id: "a-id",
						provider: { providerId: "anthropic", config: { apiModelId: "claude-sonnet-4-6" } },
					},
				},
				modeApiConfigs: { code: "a-id" },
				// Envelopes written before the migrations were removed still carry this record.
				migrations: { rateLimitSecondsMigrated: false },
			},
		}

		/** A machine whose profiles are still in the secret storage. */
		const seedLegacy = (envelope: unknown = legacyEnvelope) => {
			globalState.clear()
			legacySecrets.set(LEGACY_PROFILES_KEY, JSON.stringify(envelope))
			legacySecrets.set(LEGACY_SECRETS_KEY, JSON.stringify({ "a-id": { apiKey: "a-key" } }))
		}

		afterEach(() => {
			vi.unstubAllEnvs()
		})

		it("moves the profiles with their keys into the file on the first operation and leaves the legacy entries", async () => {
			seedLegacy()
			const legacyBefore = new Map(legacySecrets)

			await new ProviderSettingsManager(mockContext).initialize()

			expect(readSettings()).toEqual({
				profiles: {
					current: "a",
					modes: { code: "a" },
					list: {
						a: { id: "a-id", apiProvider: "anthropic", apiModelId: "claude-sonnet-4-6", apiKey: "a-key" },
					},
				},
			})
			expect(legacySecrets).toEqual(legacyBefore)
		})

		it("moves the profiles without keys when the legacy key record is not JSON", async () => {
			seedLegacy()
			legacySecrets.set(LEGACY_SECRETS_KEY, "{ not json")

			await new ProviderSettingsManager(mockContext).initialize()

			expect(writtenProfiles().list).toEqual({
				a: { id: "a-id", apiProvider: "anthropic", apiModelId: "claude-sonnet-4-6" },
			})
		})

		it("fails on a legacy record of another schema version and writes no file", async () => {
			seedLegacy({ currentApiConfigName: "a", apiConfigs: {} })

			await expect(new ProviderSettingsManager(mockContext).initialize()).rejects.toThrow(
				"only version 2 is supported",
			)
			expect(fs.existsSync(SETTINGS_PATH)).toBe(false)
		})

		it("does not read the legacy storage in the CLI", async () => {
			vi.stubEnv(CLI_RUNTIME_ENV.runtime, "1")
			seedLegacy()

			const manager = new ProviderSettingsManager(mockContext)

			expect((await manager.listConfig()).map(({ name }) => name)).toEqual(["default"])
			expect(fs.existsSync(SETTINGS_PATH)).toBe(false)
		})

		it("adds the moved profiles to the ones the file has already, once per machine", async () => {
			seedLegacy()
			seedProfiles({ current: "cli", list: { cli: { apiProvider: "openai", openAiModelId: "m", id: "cli" } } })

			await new ProviderSettingsManager(mockContext).initialize()

			expect(writtenProfiles()).toEqual({
				current: "cli",
				modes: { code: "a" },
				list: {
					cli: { apiProvider: "openai", openAiModelId: "m", id: "cli" },
					a: { id: "a-id", apiProvider: "anthropic", apiModelId: "claude-sonnet-4-6", apiKey: "a-key" },
				},
			})

			const manager = new ProviderSettingsManager(mockContext)
			await manager.deleteConfig("a")
			await new ProviderSettingsManager(mockContext).initialize()
			expect(Object.keys(writtenProfiles().list)).toEqual(["cli"])
		})

		it("resetAllConfigs removes the profiles section and the legacy entries, so nothing moves back", async () => {
			seedLegacy()
			writeSettings({ theme: "dark", profiles: { current: "x", list: { x: { apiProvider: "anthropic" } } } })

			await providerSettingsManager.resetAllConfigs()

			expect(readSettings()).toEqual({ theme: "dark" })
			expect(legacySecrets.size).toBe(0)
			expect((await providerSettingsManager.listConfig()).map(({ name }) => name)).toEqual(["default"])
		})
	})

	it.each([
		["initialize", (m: ProviderSettingsManager) => m.initialize(), "Failed to initialize config: Error: "],
		["listConfig", (m: ProviderSettingsManager) => m.listConfig(), "Failed to list configs: Error: "],
		["saveConfig", (m: ProviderSettingsManager) => m.saveConfig("a", {}), "Failed to save config: Error: "],
		["getProfile", (m: ProviderSettingsManager) => m.getProfile({ name: "a" }), "Failed to get profile: "],
		["deleteConfig", (m: ProviderSettingsManager) => m.deleteConfig("a"), "Failed to delete config: Error: "],
		["hasConfig", (m: ProviderSettingsManager) => m.hasConfig("a"), "Failed to check config existence: Error: "],
		[
			"setModeConfig",
			(m: ProviderSettingsManager) => m.setModeConfig("code", "a-id"),
			"Failed to set mode config: Error: ",
		],
		[
			"setModeConfigs",
			(m: ProviderSettingsManager) => m.setModeConfigs(["code"], "a-id"),
			"Failed to set mode configs: Error: ",
		],
		[
			"getModeConfigId",
			(m: ProviderSettingsManager) => m.getModeConfigId("code"),
			"Failed to get mode config: Error: ",
		],
		["getModeConfigs", (m: ProviderSettingsManager) => m.getModeConfigs(), "Failed to get mode configs: Error: "],
		["readProfiles", (m: ProviderSettingsManager) => m.readProfiles(), "Failed to read provider profiles: Error: "],
		["export", (m: ProviderSettingsManager) => m.export(), "Failed to export provider profiles: Error: "],
		[
			"import",
			(m: ProviderSettingsManager) => m.import({ currentApiConfigName: "a", apiConfigs: {} }),
			"Failed to import provider profiles: Error: ",
		],
		[
			"syncCloudProfiles",
			(m: ProviderSettingsManager) => m.syncCloudProfiles({}),
			"Failed to sync cloud profiles: Error: ",
		],
	] as const)("%s names what failed when the settings file is not JSON", async (_method, call, prefix) => {
		fs.writeFileSync(SETTINGS_PATH, "{ not json")

		await expect(call(providerSettingsManager)).rejects.toThrow(`${prefix}${SETTINGS_PATH} is not valid JSON: `)
		expect(settingsText()).toBe("{ not json")
	})

	it("says where the settings file stops being JSON without quoting the keys in it", async () => {
		fs.writeFileSync(SETTINGS_PATH, '{\n  "profiles": { "list": { "a": { "apiKey": sk-ant-secret } } }\n}')

		const error = await providerSettingsManager.listConfig().catch((error: Error) => error)

		expect(String(error)).toContain(`${SETTINGS_PATH} is not valid JSON: unexpected character at line 2 column 44`)
		expect(String(error)).not.toContain("sk-")
	})

	it("syncCloudProfiles deletes secrets of removed cloud profiles and updates currentApiConfigName on renames", async () => {
		const cloudId = await providerSettingsManager.saveConfig("cloud-old", {
			apiProvider: "openai",
			openAiApiKey: "cloud-secret-1",
		})
		await providerSettingsManager.saveConfig("local-name", {
			apiProvider: "anthropic",
			apiKey: "local-secret-1",
		})
		await providerSettingsManager.import({
			...(await providerSettingsManager.readProfiles()),
			currentApiConfigName: "cloud-old",
			cloudProfileIds: [cloudId],
		})

		// Rename active cloud profile and collide with an existing local profile
		await providerSettingsManager.syncCloudProfiles(
			{
				"local-name": { id: cloudId, apiProvider: "openai" },
			},
			"cloud-old",
		)
		let profiles = await providerSettingsManager.readProfiles()
		expect(profiles.currentApiConfigName).toBe("local-name")
		expect(profiles.apiConfigs["local-name_local"]).toBeDefined()

		// Deleting the removed cloud profile drops its secrets
		await providerSettingsManager.syncCloudProfiles({})
		profiles = await providerSettingsManager.readProfiles()
		expect(profiles.apiConfigs["local-name"]).toBeUndefined()
		const rawFile = JSON.parse(settingsText())
		expect(rawFile.profiles.secrets?.[cloudId]).toBeUndefined()
	})
})
