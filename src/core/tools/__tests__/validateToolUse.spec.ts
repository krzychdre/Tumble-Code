// npx vitest run src/core/tools/__tests__/validateToolUse.spec.ts

import type { ModeConfig } from "@tumble-code/types"

import { modes } from "../../../shared/modes"
import { TOOL_GROUPS } from "@tumble-code/types"

import { validateToolUse, isToolAllowedForMode } from "../validateToolUse"

const codeMode = modes.find((m) => m.slug === "code")?.slug || "code"
const architectMode = modes.find((m) => m.slug === "architect")?.slug || "architect"
const askMode = modes.find((m) => m.slug === "ask")?.slug || "ask"

describe("mode-validator", () => {
	describe("isToolAllowedForMode", () => {
		describe("code mode", () => {
			it("allows all code mode tools", () => {
				// Code mode has all groups
				Object.entries(TOOL_GROUPS).forEach(([_, config]) => {
					config.tools.forEach((tool: string) => {
						expect(isToolAllowedForMode(tool, codeMode, [])).toBe(true)
					})
				})
			})

			it("disallows unknown tools", () => {
				expect(isToolAllowedForMode("unknown_tool" as any, codeMode, [])).toBe(false)
			})
		})

		describe("architect mode", () => {
			it("allows configured tools", () => {
				// Architect mode has read and mcp groups
				const architectTools = [...TOOL_GROUPS.read.tools, ...TOOL_GROUPS.mcp.tools]
				architectTools.forEach((tool) => {
					expect(isToolAllowedForMode(tool, architectMode, [])).toBe(true)
				})
			})
		})

		describe("ask mode", () => {
			it("allows configured tools", () => {
				// Ask mode has read and mcp groups
				const askTools = [...TOOL_GROUPS.read.tools, ...TOOL_GROUPS.mcp.tools]
				askTools.forEach((tool) => {
					expect(isToolAllowedForMode(tool, askMode, [])).toBe(true)
				})
			})
		})

		describe("custom modes", () => {
			it("allows tools from custom mode configuration", () => {
				const customModes: ModeConfig[] = [
					{
						slug: "custom-mode",
						name: "Custom Mode",
						roleDefinition: "Custom role",
						groups: ["read", "edit"] as const,
					},
				]
				// Should allow tools from read and edit groups
				expect(isToolAllowedForMode("read_file", "custom-mode", customModes)).toBe(true)
				expect(isToolAllowedForMode("write_to_file", "custom-mode", customModes)).toBe(true)
				// Should not allow tools from other groups
				expect(isToolAllowedForMode("execute_command", "custom-mode", customModes)).toBe(false)
			})

			it("allows custom mode to override built-in mode", () => {
				const customModes: ModeConfig[] = [
					{
						slug: codeMode,
						name: "Custom Code Mode",
						roleDefinition: "Custom role",
						groups: ["read"] as const,
					},
				]
				// Should allow tools from read group
				expect(isToolAllowedForMode("read_file", codeMode, customModes)).toBe(true)
				// Should not allow tools from other groups
				expect(isToolAllowedForMode("write_to_file", codeMode, customModes)).toBe(false)
			})

			it("respects tool requirements in custom modes", () => {
				const customModes: ModeConfig[] = [
					{
						slug: "custom-mode",
						name: "Custom Mode",
						roleDefinition: "Custom role",
						groups: ["edit"] as const,
					},
				]
				const requirements = { apply_diff: false }

				// Should respect disabled requirement even if tool group is allowed
				expect(isToolAllowedForMode("apply_diff", "custom-mode", customModes, requirements)).toBe(false)

				// Should allow other edit tools
				expect(isToolAllowedForMode("write_to_file", "custom-mode", customModes, requirements)).toBe(true)
			})
		})

		describe("dynamic MCP tools", () => {
			it("allows dynamic MCP tools when mcp group is in mode groups", () => {
				// Code mode has mcp group, so dynamic MCP tools should be allowed
				expect(isToolAllowedForMode("mcp_context7_resolve-library-id", codeMode, [])).toBe(true)
				expect(isToolAllowedForMode("mcp_serverName_toolName", codeMode, [])).toBe(true)
			})

			it("disallows dynamic MCP tools when mcp group is not in mode groups", () => {
				const customModes: ModeConfig[] = [
					{
						slug: "no-mcp-mode",
						name: "No MCP Mode",
						roleDefinition: "Custom role",
						groups: ["read", "edit"] as const,
					},
				]
				// Custom mode without mcp group should not allow dynamic MCP tools
				expect(isToolAllowedForMode("mcp_context7_resolve-library-id", "no-mcp-mode", customModes)).toBe(false)
				expect(isToolAllowedForMode("mcp_serverName_toolName", "no-mcp-mode", customModes)).toBe(false)
			})

			it("allows dynamic MCP tools in custom mode with mcp group", () => {
				const customModes: ModeConfig[] = [
					{
						slug: "custom-mcp-mode",
						name: "Custom MCP Mode",
						roleDefinition: "Custom role",
						groups: ["read", "mcp"] as const,
					},
				]
				expect(isToolAllowedForMode("mcp_context7_resolve-library-id", "custom-mcp-mode", customModes)).toBe(
					true,
				)
			})
		})

		describe("tool requirements", () => {
			it("respects tool requirements when provided", () => {
				const requirements = { apply_diff: false }
				expect(isToolAllowedForMode("apply_diff", codeMode, [], requirements)).toBe(false)

				const enabledRequirements = { apply_diff: true }
				expect(isToolAllowedForMode("apply_diff", codeMode, [], enabledRequirements)).toBe(true)
			})

			it("allows tools when their requirements are not specified", () => {
				const requirements = { some_other_tool: true }
				expect(isToolAllowedForMode("apply_diff", codeMode, [], requirements)).toBe(true)
			})

			it("handles undefined and empty requirements", () => {
				expect(isToolAllowedForMode("apply_diff", codeMode, [], undefined)).toBe(true)
				expect(isToolAllowedForMode("apply_diff", codeMode, [], {})).toBe(true)
			})

			it("prioritizes requirements over mode configuration", () => {
				const requirements = { apply_diff: false }
				// Even in code mode which allows all tools, disabled requirement should take precedence
				expect(isToolAllowedForMode("apply_diff", codeMode, [], requirements)).toBe(false)
			})

			it("prioritizes requirements over ALWAYS_AVAILABLE_TOOLS", () => {
				// Tools in ALWAYS_AVAILABLE_TOOLS (switch_mode, new_task, etc.) should still
				// be blockable via toolRequirements / disabledTools
				const requirements = { switch_mode: false, new_task: false, attempt_completion: false }
				expect(isToolAllowedForMode("switch_mode", codeMode, [], requirements)).toBe(false)
				expect(isToolAllowedForMode("new_task", codeMode, [], requirements)).toBe(false)
				expect(isToolAllowedForMode("attempt_completion", codeMode, [], requirements)).toBe(false)
			})
		})
	})

	describe("validateToolUse", () => {
		it("throws error for unknown/invalid tools", () => {
			// Unknown tools should throw with a specific "Unknown tool" error
			expect(() => validateToolUse("unknown_tool" as any, "architect", [])).toThrow(
				'Unknown tool "unknown_tool". This tool does not exist.',
			)
		})

		it("throws error for disallowed tools in architect mode", () => {
			// execute_command is a valid tool but not allowed in architect mode
			expect(() => validateToolUse("execute_command", "architect", [])).toThrow(
				'Tool "execute_command" is not allowed in architect mode.',
			)
		})

		it("appends a delegation hint for disallowed tools in orchestrator mode", () => {
			expect(() => validateToolUse("execute_command", "orchestrator", [])).toThrow(
				'Tool "execute_command" is not allowed in orchestrator mode. Delegate this work to a subtask with new_task or run_parallel_tasks.',
			)
		})

		it("blocks mode-disallowed tools even if a provider declared them", () => {
			// Gemini may receive all tool declarations for history compatibility, so
			// execution-time validation must remain the final mode restriction guard.
			expect(() => validateToolUse("write_to_file", askMode, [])).toThrow(
				'Tool "write_to_file" is not allowed in ask mode.',
			)
		})

		it("does not throw for allowed tools in architect mode", () => {
			expect(() => validateToolUse("read_file", "architect", [])).not.toThrow()
		})

		it("throws error when tool requirement is not met", () => {
			const requirements = { apply_diff: false }
			expect(() => validateToolUse("apply_diff", codeMode, [], requirements)).toThrow(
				'Tool "apply_diff" is not allowed in code mode.',
			)
		})

		it("does not throw when tool requirement is met", () => {
			const requirements = { apply_diff: true }
			expect(() => validateToolUse("apply_diff", codeMode, [], requirements)).not.toThrow()
		})

		it("handles undefined requirements gracefully", () => {
			expect(() => validateToolUse("apply_diff", codeMode, [], undefined)).not.toThrow()
		})

		it("blocks tool when disabledTools is converted to toolRequirements", () => {
			const disabledTools = ["execute_command", "search_files"]
			const toolRequirements = disabledTools.reduce(
				(acc: Record<string, boolean>, tool: string) => {
					acc[tool] = false
					return acc
				},
				{} as Record<string, boolean>,
			)

			expect(() => validateToolUse("execute_command", codeMode, [], toolRequirements)).toThrow(
				'Tool "execute_command" is not allowed in code mode.',
			)
			expect(() => validateToolUse("search_files", codeMode, [], toolRequirements)).toThrow(
				'Tool "search_files" is not allowed in code mode.',
			)
		})

		it("allows non-disabled tools when disabledTools is converted to toolRequirements", () => {
			const disabledTools = ["execute_command"]
			const toolRequirements = disabledTools.reduce(
				(acc: Record<string, boolean>, tool: string) => {
					acc[tool] = false
					return acc
				},
				{} as Record<string, boolean>,
			)

			expect(() => validateToolUse("read_file", codeMode, [], toolRequirements)).not.toThrow()
			expect(() => validateToolUse("write_to_file", codeMode, [], toolRequirements)).not.toThrow()
		})

		it("handles empty disabledTools array converted to toolRequirements", () => {
			const disabledTools: string[] = []
			const toolRequirements = disabledTools.reduce(
				(acc: Record<string, boolean>, tool: string) => {
					acc[tool] = false
					return acc
				},
				{} as Record<string, boolean>,
			)

			expect(() => validateToolUse("execute_command", codeMode, [], toolRequirements)).not.toThrow()
		})
	})
})

describe("isToolAllowedForMode with an edit fileRegex", () => {
	const customModes: ModeConfig[] = [
		{
			slug: "markdown-editor",
			name: "Markdown Editor",
			roleDefinition: "r",
			groups: ["read", ["edit", { fileRegex: "\\.md$" }]],
		},
		{
			slug: "docs-editor",
			name: "Documentation Editor",
			roleDefinition: "r",
			groups: ["read", ["edit", { fileRegex: "\\.(md|txt)$", description: "Documentation files only" }]],
		},
		{ slug: "broken-regex", name: "Broken", roleDefinition: "r", groups: [["edit", { fileRegex: "([" }]] },
		{ slug: "plain-edit", name: "Plain Edit", roleDefinition: "r", groups: ["read", "edit"] },
		{ slug: "read-only", name: "Read Only", roleDefinition: "r", groups: ["read"] },
	]
	const patch = (file: string) => `*** Begin Patch\n*** Update File: ${file}\n@@ \n-old\n+new\n*** End Patch`
	const replace = (file: string) => ({ file_path: file, old_string: "a", new_string: "b" })

	it.each([
		["write_to_file", "markdown-editor", { path: "a.md", content: "x" }, undefined],
		["apply_diff", "markdown-editor", { path: "a.md", diff: "- a\n+ b" }, undefined],
		["write_to_file", "docs-editor", { path: "a.txt", content: "x" }, undefined],
		["write_to_file", "architect", { path: "plan.md", content: "x" }, undefined],
		// Only the path has streamed in yet: nothing to check.
		["write_to_file", "markdown-editor", { path: "a.js" }, undefined],
		["apply_patch", "markdown-editor", { patch: patch("a.md") }, ["apply_patch"]],
		["search_replace", "markdown-editor", replace("a.md"), ["search_replace"]],
		["edit_file", "architect", replace("a.md"), ["edit_file"]],
	])("allows %s in %s for %j", (tool, mode, params, included) => {
		expect(isToolAllowedForMode(tool, mode, customModes, undefined, params, included)).toBe(true)
	})

	it.each([
		["write_to_file", "markdown-editor", { path: "a.js", content: "x" }, undefined, "\\.md$. Got: a.js"],
		["apply_diff", "architect", { path: "a.py", diff: "- a\n+ b" }, undefined, "(Markdown files only)"],
		["write_to_file", "docs-editor", { path: "a.js", content: "x" }, undefined, "(Documentation files only)"],
		["apply_patch", "markdown-editor", { patch: patch("a.js") }, ["apply_patch"], "Got: a.js"],
		[
			"apply_patch",
			"markdown-editor",
			{ patch: patch("a.md").replace("@@", "*** Move to: evil.ts\n@@") },
			["apply_patch"],
			"Got: evil.ts",
		],
		["search_replace", "markdown-editor", replace("a.js"), ["search_replace"], "Got: a.js"],
		["edit_file", "architect", replace("a.js"), ["edit_file"], "Got: a.js"],
		// An invalid pattern matches nothing rather than crashing the validation.
		["write_to_file", "broken-regex", { path: "a.md", content: "x" }, undefined, "Got: a.md"],
		["write_to_file", "markdown-editor", { path: "empty.ts", content: "" }, undefined, "Got: empty.ts"],
		[
			"apply_patch",
			"markdown-editor",
			{ patch: "  *** Update File: indented.ts\n@@\n-a\n+b" },
			["apply_patch"],
			"Got: indented.ts",
		],
	])("refuses %s in %s for %j", (tool, mode, params, included, message) => {
		expect(() => isToolAllowedForMode(tool, mode, customModes, undefined, params, included)).toThrow(
			expect.objectContaining({ name: "FileRestrictionError", message: expect.stringContaining(message) }),
		)
	})

	it.each([
		["an unknown mode", "write_to_file", "non-existent", undefined, false],
		["an opt-in tool not included", "search_and_replace", "plain-edit", undefined, false],
		["an opt-in tool included", "search_and_replace", "plain-edit", ["search_and_replace"], true],
		[
			"an included opt-in tool outside the mode's groups",
			"search_and_replace",
			"read-only",
			["search_and_replace"],
			false,
		],
	])("for %s answers %s", (_, tool, mode, included, allowed) => {
		expect(isToolAllowedForMode(tool, mode, customModes, undefined, undefined, included)).toBe(allowed)
	})
})
