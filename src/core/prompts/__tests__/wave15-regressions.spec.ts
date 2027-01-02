import { describe, it, expect, vi } from "vitest"
import type OpenAI from "openai"

vi.mock("../sections/custom-instructions", () => ({
	addCustomInstructions: vi.fn().mockResolvedValue(""),
}))

import { getSkillsSection } from "../sections/skills"
import { getToolMinimalExample } from "../tools/native-tools/examples"
import { filterNativeToolsForMode } from "../tools/filter-tools-for-mode"
import { getAllModesWithPrompts, getFullModeDetails } from "../modeDetails"
import { formatResponse } from "../responses"

describe("wave 1.5 prompts regressions", () => {
	it("escapes XML characters in currentMode inside getSkillsSection", async () => {
		const manager = {
			getSkillsForMode: () => [
				{
					name: "demo",
					description: "desc",
					path: "/p/SKILL.md",
					source: "project" as const,
					modeSlugs: undefined,
				},
			],
		}

		const section = await getSkillsSection(manager as never, 'code"><injected/>')
		expect(section).not.toContain('code"><injected/>')
		expect(section).toContain("&lt;injected/&gt;")
	})

	it("getToolMinimalExample guards against inherited Object.prototype keys", () => {
		expect(getToolMinimalExample("constructor")).toBeUndefined()
		expect(getToolMinimalExample("toString")).toBeUndefined()
		expect(getToolMinimalExample("__proto__")).toBeUndefined()
		expect(getToolMinimalExample("read_file")).toBeDefined()
	})

	it("filterNativeToolsForMode does not reuse stale renamed tool definitions across distinct objects", () => {
		const toolA: OpenAI.Chat.ChatCompletionTool = {
			type: "function",
			function: { name: "edit", description: "schema A", parameters: { type: "object" } },
		}
		const toolB: OpenAI.Chat.ChatCompletionTool = {
			type: "function",
			function: { name: "edit", description: "schema B", parameters: { type: "object" } },
		}
		const settings = { modelInfo: { includedTools: ["search_and_replace"] } }

		const resA = filterNativeToolsForMode([toolA], "code", undefined, undefined, settings)
		const resB = filterNativeToolsForMode([toolB], "code", undefined, undefined, settings)

		expect((resA[0] as OpenAI.Chat.ChatCompletionFunctionTool).function.description).toBe("schema A")
		expect((resB[0] as OpenAI.Chat.ChatCompletionFunctionTool).function.description).toBe("schema B")
	})

	it("getFullModeDetails and getAllModesWithPrompts both ignore description overrides", async () => {
		const overrides = { debug: { description: "should be ignored" } }
		const fromAll = getAllModesWithPrompts(undefined, overrides).find((m) => m.slug === "debug")!
		const fromFull = await getFullModeDetails("debug", undefined, overrides)

		expect(fromFull.description).toBe(fromAll.description)
		expect(fromFull.description).not.toBe("should be ignored")
	})

	it("formatResponse.imageBlocks safely skips malformed and non-image data URLs", () => {
		const blocks = formatResponse.imageBlocks([
			"not-a-data-url",
			"data:text/plain;base64,SGVsbG8=",
			"data:image/png,missing-base64",
			"data:image/png;base64,",
			"data:image/png;base64,iVBORw0KGgo=",
		])

		expect(blocks).toEqual([
			{
				type: "image",
				source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
			},
		])
	})
})
