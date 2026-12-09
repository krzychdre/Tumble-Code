import { openAiModelInfoSaneDefaults, type ProviderSettings } from "@tumble-code/types"

import { buildProviderOverride, readProfiles, startProfile, summarizeProviderSettings } from "../provider-config.js"

const profiles = readProfiles({
	current: "main",
	modes: { ask: "local", debug: "broken" },
	list: {
		main: { id: "id-main", apiProvider: "anthropic", apiKey: "sk-main", apiModelId: "claude-sonnet-5" },
		local: { apiProvider: "openai", openAiModelId: "GLM-5.3", openAiBaseUrl: "http://local/v1" },
		broken: { apiProvider: "anthropic", apiModelID: "typo" },
	},
})

describe("readProfiles", () => {
	it("reads the profiles flat with their keys and skips what the extension skips", () => {
		expect(profiles.list).toEqual([
			{ name: "main", settings: { apiProvider: "anthropic", apiKey: "sk-main", apiModelId: "claude-sonnet-5" } },
			{
				name: "local",
				settings: { apiProvider: "openai", openAiModelId: "GLM-5.3", openAiBaseUrl: "http://local/v1" },
			},
		])
		expect(profiles.modes).toEqual({ ask: "local" })
		expect(profiles.current).toBe("main")
		expect(profiles.problems).toEqual([
			'profile "broken": unknown key apiModelID',
			'mode "debug": its profile "broken" is skipped',
		])
	})

	it("has no profiles without a profiles section", () => {
		expect(readProfiles(undefined)).toEqual({ list: [], modes: {}, current: "", problems: [] })
	})
})

describe("startProfile", () => {
	it.each([
		["the mode's own profile", "ask", "local"],
		["the current profile for a mode without one", "code", "main"],
		["the current profile for a mode whose profile is skipped", "debug", "main"],
	])("starts on %s", (_case, mode, name) => {
		expect(startProfile(profiles, mode)?.name).toBe(name)
	})

	it("finds none when the current profile is not in the list", () => {
		expect(startProfile({ ...profiles, current: "gone" }, "code")).toBeUndefined()
	})
})

describe("buildProviderOverride", () => {
	const anthropic: ProviderSettings = { apiProvider: "anthropic", apiKey: "sk-main", apiModelId: "claude-sonnet-5" }
	const openai: ProviderSettings = {
		apiProvider: "openai",
		openAiApiKey: "sk-local",
		openAiModelId: "GLM-5.3",
		openAiBaseUrl: "http://local/v1",
		openAiCustomModelInfo: { ...openAiModelInfoSaneDefaults, contextWindow: 262144 },
	}
	const qwenInfo = { ...openAiModelInfoSaneDefaults, contextWindow: 524288 }
	const qwen: ProviderSettings = { ...openai, openAiModelId: "Qwen4-35B-A3B", openAiCustomModelInfo: qwenInfo }
	const otherProfiles = [{ name: "qwen", settings: qwen }]

	it("makes no override without provider flags", () => {
		expect(buildProviderOverride({}, anthropic, otherProfiles)).toBeUndefined()
	})

	it.each<[string, Parameters<typeof buildProviderOverride>[0], ProviderSettings | undefined, ProviderSettings]>([
		[
			"--model keeps the profile's connection",
			{ model: "claude-opus-5" },
			anthropic,
			{ ...anthropic, apiModelId: "claude-opus-5" },
		],
		[
			"--model drops the model info of the profile's own openai model",
			{ model: "Qwen3.8-4B" },
			openai,
			{
				apiProvider: "openai",
				openAiApiKey: "sk-local",
				openAiModelId: "Qwen3.8-4B",
				openAiBaseUrl: "http://local/v1",
			},
		],
		[
			"--model takes the model info of a profile running that model on the same server",
			{ model: "Qwen4-35B-A3B" },
			openai,
			{ ...openai, openAiModelId: "Qwen4-35B-A3B", openAiCustomModelInfo: qwenInfo },
		],
		[
			"--base-url to another server keeps the model info off",
			{ model: "Qwen4-35B-A3B", baseUrl: "http://elsewhere/v1" },
			openai,
			{
				apiProvider: "openai",
				openAiApiKey: "sk-local",
				openAiModelId: "Qwen4-35B-A3B",
				openAiBaseUrl: "http://elsewhere/v1",
			},
		],
		[
			"--provider of another provider starts from its defaults",
			{ provider: "openrouter", model: "x/y" },
			anthropic,
			{ apiProvider: "openrouter", openRouterModelId: "x/y" },
		],
		["--provider without a profile", { provider: "tumble" }, undefined, { apiProvider: "openrouter" }],
		[
			"--base-url writes the provider's base-url field",
			{ baseUrl: "https://proxy.example" },
			anthropic,
			{ ...anthropic, anthropicBaseUrl: "https://proxy.example" },
		],
		[
			"--reasoning-effort disabled turns reasoning off",
			{ reasoningEffort: "disabled" },
			{ ...anthropic, enableReasoningEffort: true, reasoningEffort: "high" },
			{ ...anthropic, enableReasoningEffort: false, reasoningEffort: "high" },
		],
		[
			"--reasoning-effort unspecified leaves the effort to the model",
			{ reasoningEffort: "unspecified" },
			{ ...anthropic, enableReasoningEffort: true, reasoningEffort: "high" },
			anthropic,
		],
		[
			"--reasoning-effort sets the effort",
			{ reasoningEffort: "max" },
			anthropic,
			{ ...anthropic, enableReasoningEffort: true, reasoningEffort: "max" },
		],
		[
			"--reasoning-effort lets the openai handler send it",
			{ reasoningEffort: "high" },
			openai,
			{
				...openai,
				enableReasoningEffort: true,
				reasoningEffort: "high",
				openAiCustomModelInfo: {
					...openai.openAiCustomModelInfo!,
					supportsReasoningEffort: true,
					reasoningEffort: "high",
				},
			},
		],
	])("%s", (_case, flags, profile, expected) => {
		expect(buildProviderOverride(flags, profile, otherProfiles)).toEqual(expected)
	})

	it.each<[string, Parameters<typeof buildProviderOverride>[0], ProviderSettings | undefined, string]>([
		["an unknown provider", { provider: "nope" }, anthropic, "Invalid provider: nope"],
		["no provider at all", { model: "m" }, undefined, "No provider: pass --provider"],
		[
			"a base URL the provider has no field for",
			{ baseUrl: "https://x" },
			{ apiProvider: "xai" },
			"'xai' does not support a base URL",
		],
	])("rejects %s", (_case, flags, profile, message) => {
		expect(() => buildProviderOverride(flags, profile, otherProfiles)).toThrow(message)
	})
})

describe("summarizeProviderSettings", () => {
	it("reads the model from the active provider's field, not a stale one", () => {
		expect(
			summarizeProviderSettings({
				apiProvider: "openai",
				apiModelId: "gpt-5.6-sol",
				openAiModelId: "GLM-5.3-Flash-NVFP4",
				enableReasoningEffort: true,
				reasoningEffort: "max",
			}),
		).toEqual({ provider: "openai", model: "GLM-5.3-Flash-NVFP4", reasoningEffort: "max" })
	})

	it("reports disabled reasoning, and nothing before the extension state arrives", () => {
		expect(
			summarizeProviderSettings({ apiProvider: "openrouter", enableReasoningEffort: false })?.reasoningEffort,
		).toBe("disabled")
		expect(summarizeProviderSettings(null)).toBeUndefined()
	})
})
