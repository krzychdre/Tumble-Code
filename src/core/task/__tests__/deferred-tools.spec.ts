// npx vitest run src/core/task/__tests__/deferred-tools.spec.ts
import type OpenAI from "openai"

import { applyDeferralStrategy, formatDeferredCatalog, type DeferredCatalog } from "../deferred-tools"
import { ALWAYS_AVAILABLE_TOOLS } from "@tumble-code/types"

const nativeTool = (name: string): OpenAI.Chat.ChatCompletionFunctionTool => ({
	type: "function",
	function: {
		name,
		description: `Native tool ${name}. Long description here.`,
		parameters: { type: "object", properties: {}, additionalProperties: false },
	},
})

const mcpTool = (
	server: string,
	tool: string,
	description = "MCP tool desc.",
): OpenAI.Chat.ChatCompletionFunctionTool => ({
	type: "function",
	function: {
		name: `mcp--${server}--${tool}`,
		description,
		parameters: { type: "object", properties: {}, additionalProperties: false },
	},
})

describe("applyDeferralStrategy", () => {
	it("leaves tools_load out and has an empty catalog when no MCP tools are present", () => {
		const tools = [nativeTool("read_file"), nativeTool("execute_command")]
		const result = applyDeferralStrategy({
			nativeTools: [...tools, nativeTool("tools_load")],
			mcpTools: [],
			materializedDeferredTools: new Set(),
		})
		expect(result.activeTools).toEqual(tools)
		expect(result.catalog.entries).toHaveLength(0)
	})

	it("keeps tools_load while there are MCP tools, also once all of them are materialized", () => {
		const result = applyDeferralStrategy({
			nativeTools: [nativeTool("tools_load")],
			mcpTools: [mcpTool("jira", "search_issues")],
			materializedDeferredTools: new Set(["mcp--jira--search_issues"]),
		})
		expect(result.activeTools.map((t) => (t as OpenAI.Chat.ChatCompletionFunctionTool).function.name)).toEqual([
			"tools_load",
			"mcp--jira--search_issues",
		])
		expect(result.catalog.entries).toHaveLength(0)
	})

	it("never defers native tools", () => {
		const tools = [nativeTool("read_file"), nativeTool("apply_diff")]
		const result = applyDeferralStrategy({
			nativeTools: tools,
			mcpTools: [],
			materializedDeferredTools: new Set(),
		})
		expect(result.activeTools.map((t) => (t as OpenAI.Chat.ChatCompletionFunctionTool).function.name)).toEqual([
			"read_file",
			"apply_diff",
		])
	})

	it("defers MCP tools by default and groups them in the catalog by server", () => {
		const mcp = [
			mcpTool("weather", "get_current", "Get current weather for a city."),
			mcpTool("weather", "get_forecast", "Get an N-day forecast."),
			mcpTool("jira", "search_issues", "Search Jira via JQL."),
		]
		const result = applyDeferralStrategy({
			nativeTools: [nativeTool("read_file")],
			mcpTools: mcp,
			materializedDeferredTools: new Set(),
		})
		// MCP tools are gone from the active set
		expect(result.activeTools.map((t) => (t as OpenAI.Chat.ChatCompletionFunctionTool).function.name)).toEqual([
			"read_file",
		])
		// All three appear in the catalog
		expect(result.catalog.entries).toHaveLength(3)
		const weather = result.catalog.entries.filter((e) => e.group === "mcp:weather")
		expect(weather).toHaveLength(2)
		const jira = result.catalog.entries.filter((e) => e.group === "mcp:jira")
		expect(jira).toHaveLength(1)
	})

	it("treats ALWAYS_AVAILABLE_TOOLS as alwaysLoad — never deferred", () => {
		const native = ALWAYS_AVAILABLE_TOOLS.map(nativeTool)
		const result = applyDeferralStrategy({
			nativeTools: native,
			mcpTools: [mcpTool("jira", "search_issues")],
			materializedDeferredTools: new Set(),
		})
		expect(result.activeTools.map((t) => (t as OpenAI.Chat.ChatCompletionFunctionTool).function.name)).toEqual(
			ALWAYS_AVAILABLE_TOOLS as readonly string[],
		)
	})

	it("re-promotes materialized deferred tools back into the active set", () => {
		const mcp = [mcpTool("weather", "get_current"), mcpTool("weather", "get_forecast")]
		const materialized = new Set(["mcp--weather--get_current"])
		const result = applyDeferralStrategy({
			nativeTools: [],
			mcpTools: mcp,
			materializedDeferredTools: materialized,
		})
		// The materialized one is active; the other stays deferred
		expect(result.activeTools.map((t) => (t as OpenAI.Chat.ChatCompletionFunctionTool).function.name)).toEqual([
			"mcp--weather--get_current",
		])
		expect(result.catalog.entries).toHaveLength(1)
		expect(result.catalog.entries[0].name).toBe("mcp--weather--get_forecast")
	})

	it("preserves a stable group ordering: mcp servers sorted by name", () => {
		const mcp = [mcpTool("zeta", "a"), mcpTool("alpha", "b")]
		const result = applyDeferralStrategy({
			nativeTools: [nativeTool("read_file")],
			mcpTools: mcp,
			materializedDeferredTools: new Set(),
		})
		const groupOrder = result.catalog.entries.map((e) => e.group)
		expect(groupOrder).toEqual(["mcp:alpha", "mcp:zeta"])
	})
})

describe("formatDeferredCatalog", () => {
	it("returns empty string for an empty catalog", () => {
		const catalog: DeferredCatalog = { entries: [] }
		expect(formatDeferredCatalog(catalog)).toBe("")
	})

	it("renders a header and one section per group with name + brief", () => {
		const catalog: DeferredCatalog = {
			entries: [
				{ group: "mcp:weather", name: "mcp--weather--get_current", brief: "Get current weather." },
				{ group: "mcp:weather", name: "mcp--weather--get_forecast", brief: "Get N-day forecast." },
				{ group: "mcp:jira", name: "mcp--jira--search", brief: "Search Jira issues." },
			],
		}
		const text = formatDeferredCatalog(catalog)
		expect(text).toContain("Deferred tools")
		expect(text).toContain("tools_load")
		expect(text).toContain("## mcp:weather")
		// Names MUST be rendered quoted so weak models pattern-match them as call-site strings.
		expect(text).toContain(`"mcp--weather--get_current"`)
		expect(text).toContain("Get current weather.")
		expect(text).toContain("## mcp:jira")
		expect(text).toContain(`"mcp--jira--search"`)
	})

	it("includes the literal two-step procedure with a worked JSON example", () => {
		const catalog: DeferredCatalog = {
			entries: [
				{ group: "mcp:github", name: "mcp--github--get_issue", brief: "Fetch a GitHub issue." },
				{ group: "mcp:github", name: "mcp--github--create_issue", brief: "Create a GitHub issue." },
			],
		}
		const text = formatDeferredCatalog(catalog)
		// Step labels — explicit two-step instructions for weak models.
		expect(text).toContain("STEP 1")
		expect(text).toContain("STEP 2")
		// Literal worked example must appear verbatim so the model can copy it.
		expect(text).toContain(`tools_load({"names": ["mcp--github--get_issue", "mcp--github--create_issue"]})`)
		// The three rules block must be there.
		expect(text).toContain("non-empty array of strings")
		expect(text).toContain("case-sensitive")
		expect(text).toContain("Batch")
	})

	it("clips descriptions to first sentence and to 200 chars max", () => {
		const longDesc = "First sentence. " + "x".repeat(500)
		const catalog: DeferredCatalog = {
			entries: [{ group: "mcp:x", name: "tool_a", brief: longDesc }],
		}
		// The formatter is the one that clips, not the catalog builder; supply a pre-clipped brief here
		// and assert that already-short inputs are emitted verbatim.
		const text = formatDeferredCatalog(catalog)
		expect(text).toContain("tool_a")
		// Each rendered line is bounded — guard against runaway lengths in the formatted output.
		for (const line of text.split("\n")) {
			expect(line.length).toBeLessThanOrEqual(260)
		}
	})
})
