import type OpenAI from "openai"

const SEARCH_MARKETPLACE_DESCRIPTION = `Search locally installed skills and the Tumble Marketplace catalog for Skills, MCP servers, and Modes by keyword or tag.

Use this tool when the user asks for a capability, framework, workflow, design guide, or tool integration that is not already listed in AVAILABLE SKILLS.
- Matching installed skills can be loaded immediately with the \`skill\` tool.
- Matching uninstalled marketplace skills can be passed to the \`skill\` tool, which asks the user to approve installing and loading them.
- Matching MCP servers and modes should be recommended to the user with their name, description, and URL so they can install them from Tumble Marketplace.`

export default {
	type: "function",
	function: {
		name: "search_marketplace",
		description: SEARCH_MARKETPLACE_DESCRIPTION,
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Keywords describing the skill, MCP server, or mode to find (e.g. 'apple design', 'blender walk', 'github mcp').",
				},
				item_type: {
					type: "string",
					enum: ["skill", "mcp", "mode", "all"],
					description: "Optional filter by item type. Defaults to 'all'.",
				},
				tags: {
					type: "array",
					items: { type: "string" },
					description: "Optional tags to narrow the search results.",
				},
				max_results: {
					type: "integer",
					description: "Maximum number of results to return (default 10, max 25).",
				},
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
