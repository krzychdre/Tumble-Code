// cd packages/core && npx vitest run src/profiles/__tests__/profiles.spec.ts

import { createKnownPersistedProviderProfile, type ProviderProfilesData } from "@tumble-code/types"

import { addMovedProfiles, readProfilesSection, writeProfilesSection, type ProfilesSection } from "../index.js"

const NOTHING_SKIPPED = { list: {}, modes: {} }

const glm = createKnownPersistedProviderProfile({
	id: "id-glm",
	apiProvider: "openai",
	openAiBaseUrl: "http://192.168.50.194:11111/v1",
	openAiModelId: "GLM-5.3-NVFP4",
	openAiCustomModelInfo: { contextWindow: 262144, supportsPromptCache: true },
	slimToolset: true,
})
const haiku = createKnownPersistedProviderProfile({
	id: "id-haiku",
	apiProvider: "anthropic",
	apiModelId: "claude-haiku-5-5",
})

describe("profiles section", () => {
	it("writes profiles flat with their keys and modes by name, and reads them back unchanged", () => {
		const data: ProviderProfilesData = {
			currentApiConfigName: "GLM",
			apiConfigs: { GLM: glm, Haiku: haiku },
			modeApiConfigs: { code: "id-glm", ask: "id-haiku", gone: "id-deleted" },
			cloudProfileIds: ["id-haiku"],
		}
		const secrets = { "id-glm": { openAiApiKey: "sk-glm" } }

		const section = writeProfilesSection(data, secrets, NOTHING_SKIPPED)

		expect(section).toEqual({
			current: "GLM",
			// A binding to a profile that no longer exists is dropped.
			modes: { code: "GLM", ask: "Haiku" },
			list: {
				GLM: {
					apiProvider: "openai",
					openAiBaseUrl: "http://192.168.50.194:11111/v1",
					openAiModelId: "GLM-5.3-NVFP4",
					openAiCustomModelInfo: { contextWindow: 262144, supportsPromptCache: true },
					openAiApiKey: "sk-glm",
					slimToolset: true,
					id: "id-glm",
				},
				Haiku: { apiProvider: "anthropic", apiModelId: "claude-haiku-5-5", id: "id-haiku" },
			},
			cloudProfileIds: ["id-haiku"],
		})

		const read = readProfilesSection(section)
		expect(read.problems).toEqual([])
		expect(read.data).toEqual({ ...data, modeApiConfigs: { code: "id-glm", ask: "id-haiku" } })
		expect(read.secrets).toEqual(secrets)
	})

	it("reads a hand-written profile without an id under its name, with only its own provider's key apart", () => {
		const local = { apiProvider: "openai", openAiModelId: "Qwen3.8-27B", openAiApiKey: "sk-local" }
		const read = readProfilesSection({
			current: "local",
			modes: { code: "local" },
			list: { local: { ...local, apiKey: "sk-ant-other", codeIndexQdrantApiKey: "qdrant-key" } },
		})

		expect(read.problems).toEqual([])
		expect(read.data.apiConfigs.local?.id).toBe("local")
		expect(read.data.modeApiConfigs).toEqual({ code: "local" })
		expect(read.secrets).toEqual({ local: { openAiApiKey: "sk-local" } })
	})

	it("skips and reports an unreadable profile and the modes bound to it, and writes them back as written", () => {
		const typo = { apiProvider: "openai", openAiModelId: "GLM-5.3-NVFP4", openAiBaseURL: "http://x/v1" }
		const badValue = { apiProvider: "openai", openAiModelId: 5 }
		// A copy that kept the id: its key must not become Haiku's.
		const copy = { apiProvider: "openai", openAiModelId: "m", openAiApiKey: "sk-copy", id: "id-haiku" }
		const section: ProfilesSection = {
			current: "Haiku",
			modes: { code: "Typo", ask: "Missing", debug: "Haiku" },
			list: { Typo: typo, BadValue: badValue, Haiku: { apiProvider: "anthropic", id: "id-haiku" }, Copy: copy },
		}

		const read = readProfilesSection(section)

		expect(Object.keys(read.data.apiConfigs)).toEqual(["Haiku"])
		expect(read.data.modeApiConfigs).toEqual({ debug: "id-haiku" })
		expect(read.secrets).toEqual({})
		expect(read.problems).toEqual([
			'profile "Typo": unknown key openAiBaseURL',
			'profile "BadValue": openAiModelId: Invalid input: expected string, received number',
			'profile "Copy": its id "id-haiku" is the id of profile "Haiku"',
			'mode "code": its profile "Typo" is skipped',
			'mode "ask": no profile named "Missing"',
		])

		const written = writeProfilesSection(read.data, read.secrets, read.skipped)
		expect(written.list).toEqual({ ...section.list, Haiku: { apiProvider: "anthropic", id: "id-haiku" } })
		expect(written.modes).toEqual({ debug: "Haiku", code: "Typo", ask: "Missing" })
	})

	it("lets a saved profile and binding replace a skipped one of the same name and mode", () => {
		const read = readProfilesSection({
			current: "Typo",
			modes: { code: "Typo" },
			list: { Typo: { apiProvider: "openai", openAiBaseURL: "http://x/v1" } },
		})
		read.data.apiConfigs.Typo = haiku
		read.data.modeApiConfigs = { code: "id-haiku" }

		const written = writeProfilesSection(read.data, read.secrets, read.skipped)

		expect(written.list).toEqual({
			Typo: { apiProvider: "anthropic", apiModelId: "claude-haiku-5-5", id: "id-haiku" },
		})
		expect(written.modes).toEqual({ code: "Typo" })
	})

	it.each([
		["retired", "cerebras"],
		["unknown", "provider-of-a-newer-version"],
	])("keeps every field of a %s provider's profile, unchecked", (_, apiProvider) => {
		const entry = { apiProvider, someOldField: "kept", apiKey: "sk-old", id: "id-old" }

		const read = readProfilesSection({ current: "old", list: { old: entry } })

		expect(read.problems).toEqual([])
		expect(read.secrets).toEqual({ "id-old": { apiKey: "sk-old" } })
		expect(writeProfilesSection(read.data, read.secrets, read.skipped).list).toEqual({ old: entry })
	})

	it("adds moved profiles and bindings without replacing what the file has", () => {
		const read = readProfilesSection({
			current: "GLM",
			modes: { code: "GLM", ask: "Typo" },
			list: {
				GLM: { apiProvider: "openai", openAiModelId: "GLM-5.3-NVFP4", id: "id-glm" },
				Typo: { apiProvider: "openai", openAiBaseURL: "http://x/v1" },
			},
		})

		const merged = addMovedProfiles(read, {
			data: {
				currentApiConfigName: "Haiku",
				apiConfigs: {
					GLM: haiku, // same name as a file profile
					Typo: haiku, // same name as a skipped file profile
					"GLM copy": glm, // same id as a file profile
					Haiku: haiku,
				},
				modeApiConfigs: { code: "id-haiku", ask: "id-haiku", debug: "id-haiku", gone: "id-deleted" },
			},
			secrets: { "id-haiku": { apiKey: "sk-haiku" }, "id-glm": { openAiApiKey: "sk-moved" } },
		})

		expect(Object.keys(merged.data.apiConfigs)).toEqual(["GLM", "Haiku"])
		expect(merged.data.apiConfigs.GLM?.id).toBe("id-glm")
		expect(merged.data.currentApiConfigName).toBe("GLM")
		expect(merged.data.modeApiConfigs).toEqual({ code: "id-glm", debug: "id-haiku" })
		expect(merged.secrets).toEqual({ "id-haiku": { apiKey: "sk-haiku" } })
		expect(merged.skipped).toEqual(read.skipped)
	})

	it("does not collide with Object.prototype keys like toString, constructor, or __proto__", () => {
		const list: Record<string, Record<string, unknown>> = Object.create(null)
		list["toString"] = { apiProvider: "anthropic", id: "id-ts" }
		list["constructor"] = { apiProvider: "anthropic", id: "id-ctor" }
		list["__proto__"] = { apiProvider: "anthropic", id: "id-proto" }
		const modes: Record<string, string> = Object.create(null)
		modes["code"] = "toString"
		modes["ask"] = "constructor"
		modes["debug"] = "__proto__"

		const read = readProfilesSection({ current: "toString", modes, list })
		expect(read.problems).toEqual([])
		expect(Object.hasOwn(read.data.apiConfigs, "toString")).toBe(true)
		expect(Object.hasOwn(read.data.apiConfigs, "constructor")).toBe(true)
		expect(Object.hasOwn(read.data.apiConfigs, "__proto__")).toBe(true)
		expect(read.data.modeApiConfigs?.code).toBe("id-ts")
		expect(read.data.modeApiConfigs?.ask).toBe("id-ctor")
		expect(read.data.modeApiConfigs?.debug).toBe("id-proto")

		// Unknown mode referencing "toString" must not find Object.prototype.toString.
		const missingRead = readProfilesSection({ current: "a", modes: { code: "toString" }, list: {} })
		expect(missingRead.problems).toEqual(['mode "code": no profile named "toString"'])
		expect(({} as Record<string, unknown>).polluted).toBeUndefined()

		const written = writeProfilesSection(read.data, read.secrets, read.skipped)
		expect(Object.hasOwn(written.list, "toString")).toBe(true)
		expect(Object.hasOwn(written.list, "constructor")).toBe(true)
		expect(Object.hasOwn(written.list, "__proto__")).toBe(true)
	})
})
