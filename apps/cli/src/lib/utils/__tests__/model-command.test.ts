import {
	buildProfileRows,
	formatProfileList,
	formatProfileSwitched,
	hasOtherProfile,
	profileForMode,
	type ProfilesState,
} from "../model-command.js"

const main = { id: "id-main", name: "main", apiProvider: "anthropic" as const, modelId: "claude-sonnet-5" }
const profiles: ProfilesState = {
	currentApiConfigName: "main",
	modeApiConfigs: { ask: "id-local" },
	listApiConfigMeta: [main, { id: "id-local", name: "local", apiProvider: "openai", modelId: "GLM-5.3" }],
}

describe("profileForMode", () => {
	it.each([
		["ask", "local"],
		["code", "main"],
	])("%s mode runs %s", (mode, name) => {
		expect(profileForMode(profiles, mode)?.name).toBe(name)
	})
})

describe("hasOtherProfile", () => {
	it("offers a choice only when a profile besides the running one is listed", () => {
		const onlyMain = { listApiConfigMeta: [main] }

		expect(hasOtherProfile(buildProfileRows(profiles, "main"))).toBe(true)
		expect(hasOtherProfile(buildProfileRows(onlyMain, "main"))).toBe(false)
		// An override runs none of them.
		expect(hasOtherProfile(buildProfileRows(onlyMain, undefined))).toBe(true)
	})
})

describe("formatProfileList", () => {
	it("names the only profile, or says there is none", () => {
		const settingsPath = "~/.roo/settings.json"
		const only = buildProfileRows({ listApiConfigMeta: [main] }, "main")

		expect(formatProfileList({ mode: "code", rows: only, settingsPath })).toContain(
			"code mode runs profile main (anthropic claude-sonnet-5), the only one in ~/.roo/settings.json.",
		)
		expect(formatProfileList({ mode: "code", rows: [], settingsPath })).toContain(
			"No provider profile in ~/.roo/settings.json.",
		)
	})
})

describe("formatProfileSwitched", () => {
	it.each([
		[true, "code mode now runs profile local (GLM-5.3), saved in ~/.roo/settings.json."],
		[false, "Every mode now runs profile local (GLM-5.3) for the rest of this session"],
	])("says where the choice lives (saved: %s)", (saved, line) => {
		expect(
			formatProfileSwitched({
				mode: "code",
				name: "local",
				model: "GLM-5.3",
				saved,
				settingsPath: "~/.roo/settings.json",
			}),
		).toContain(line)
	})
})
