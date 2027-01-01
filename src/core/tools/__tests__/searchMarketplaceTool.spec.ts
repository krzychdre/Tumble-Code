import type { Task } from "../../task/Task"
import type { ToolUse } from "../../../shared/tools"
import { searchMarketplaceTool } from "../SearchMarketplaceTool"

function setup({
	localSkills = [] as any[],
	marketplaceItems = [] as any[],
	installedMetadata = { project: {}, global: {} } as any,
} = {}) {
	const skillsManager = {
		whenReady: vi.fn().mockResolvedValue(undefined),
		getAllSkills: vi.fn().mockReturnValue(localSkills),
	}
	const marketplaceManager = {
		getCurrentItems: vi.fn().mockResolvedValue(marketplaceItems),
		getInstallationMetadata: vi.fn().mockResolvedValue(installedMetadata),
	}
	const task = {
		consecutiveMistakeCount: 2,
		didToolFailInCurrentTurn: false,
		recordToolError: vi.fn(),
		say: vi.fn().mockResolvedValue(undefined),
		sayAndCreateMissingParamError: vi.fn().mockResolvedValue("missing query"),
		providerRef: {
			deref: () => ({
				getSkillsManager: () => skillsManager,
				getMarketplaceManager: () => marketplaceManager,
			}),
		},
	}
	const callbacks = {
		askApproval: vi.fn(),
		handleError: vi.fn(),
		pushToolResult: vi.fn(),
		toolCallId: "call-mp-1",
	}
	const run = (nativeArgs: Record<string, unknown>) =>
		searchMarketplaceTool.handle(
			task as unknown as Task,
			{
				type: "tool_use",
				name: "search_marketplace",
				id: "call-mp-1",
				params: nativeArgs,
				partial: false,
				nativeArgs,
			} as ToolUse<"search_marketplace">,
			callbacks,
		)
	return { task, callbacks, run }
}

describe("searchMarketplaceTool", () => {
	it("requires a non-empty query", async () => {
		const { task, callbacks, run } = setup()
		await run({ query: "   " })
		expect(callbacks.pushToolResult).toHaveBeenCalledWith("missing query")
		expect(task.didToolFailInCurrentTurn).toBe(true)
	})

	it("merges local installed skills and marketplace items with status labels", async () => {
		const { task, callbacks, run } = setup({
			localSkills: [
				{
					name: "apple-design",
					description: "Review UI against Apple HIG",
					path: "/proj/.roo/skills/apple-design/SKILL.md",
					source: "project",
					tags: ["design", "apple"],
				},
			],
			marketplaceItems: [
				{
					type: "skill",
					id: "apple-design",
					name: "apple-design",
					description: "Remote duplicate",
					repoUrl: "https://github.com/dickwu/apple-design-skill",
					skillPath: ".",
				},
				{
					type: "skill",
					id: "unslop",
					name: "unslop",
					description: "Polish generic AI UI design",
					repoUrl: "https://github.com/heydamir/unslop",
					skillPath: "skills/unslop",
					sourceRepo: "heydamir/unslop",
					tags: ["design", "ui"],
				},
				{
					type: "mcp",
					id: "blender",
					name: "Blender",
					description: "Connect to Blender for 3D design",
					url: "https://github.com/ahujasid/blender-mcp",
					content: "{}",
					tags: ["blender", "design"],
				},
			],
		})

		await run({ query: "design" })

		expect(task.consecutiveMistakeCount).toBe(0)
		expect(task.say).toHaveBeenCalledWith(
			"tool",
			JSON.stringify({ tool: "searchMarketplace", query: "design", matchCount: 3 }),
		)
		const output = callbacks.pushToolResult.mock.calls[0][0] as string
		expect(output).toContain("apple-design (installed (project))")
		expect(output).not.toContain("Remote duplicate")
		expect(output).toContain("[skill] unslop — unslop (marketplace) (repo: heydamir/unslop)")
		expect(output).toContain("[mcp] blender — Blender (marketplace)")
	})

	it("filters by item_type and tags", async () => {
		const { callbacks, run } = setup({
			marketplaceItems: [
				{
					type: "skill",
					id: "animation",
					name: "animation",
					description: "Blender animation",
					repoUrl: "https://github.com/arjun988/blender-skills",
					skillPath: ".claude/skills/animation",
					tags: ["blender", "3d"],
				},
				{
					type: "mcp",
					id: "blender",
					name: "Blender",
					description: "Blender MCP",
					url: "https://github.com/ahujasid/blender-mcp",
					content: "{}",
					tags: ["blender", "3d"],
				},
			],
		})

		await run({ query: "blender", item_type: "mcp", tags: ["3d"] })
		const output = callbacks.pushToolResult.mock.calls[0][0] as string
		expect(output).toContain("[mcp] blender")
		expect(output).not.toContain("[skill] animation")
	})

	it("marks paid cloud MCP servers with [$]", async () => {
		const { callbacks, run } = setup({
			marketplaceItems: [
				{
					type: "mcp",
					id: "stripe",
					name: "Stripe",
					description: "Stripe hosted MCP",
					url: "https://github.com/stripe/ai",
					content: "{}",
					requiresPaidService: true,
				},
			],
		})

		await run({ query: "stripe", item_type: "mcp" })
		const output = callbacks.pushToolResult.mock.calls[0][0] as string
		expect(output).toContain("[mcp] stripe — Stripe [$] (marketplace)")
	})
})
