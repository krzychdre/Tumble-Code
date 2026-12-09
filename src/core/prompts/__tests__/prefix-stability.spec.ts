// npx vitest run src/core/prompts/__tests__/prefix-stability.spec.ts
//
// WS-F: the system prompt has to be KV-cache friendly.
//
// A provider that caches by prompt prefix (llama.cpp locally, Z.ai/GLM and
// DeepSeek-style prefix caches remotely) reuses a cached request only up to the
// first byte that differs. Two properties are therefore load-bearing and are
// asserted here against the REAL assembly, never a stub:
//
//  1. BYTE STABILITY: the same inputs produce byte-identical output, so nothing
//     volatile (a timestamp, a Map iteration order, a locale-dependent sort)
//     leaks into the prompt.
//  2. COMMON-PREFIX MAXIMIZATION: two modes on the same workspace share the
//     whole stable head, so a mode switch does not re-prefill from token 1.

vi.mock("os", () => {
	const os = {
		homedir: () => "/home/user",
		platform: () => "linux",
		arch: () => "x64",
		type: () => "Linux",
		release: () => "5.4.0",
		hostname: () => "test-host",
		tmpdir: () => "/tmp",
		endianness: () => "LE",
		loadavg: () => [0, 0, 0],
		totalmem: () => 8589934592,
		freemem: () => 4294967296,
		cpus: () => [],
		networkInterfaces: () => ({}),
		userInfo: () => ({ username: "test", uid: 1000, gid: 1000, shell: "/bin/bash", homedir: "/home/user" }),
	}
	return { default: os, ...os }
})

vi.mock("default-shell", () => ({ default: "/bin/zsh" }))
vi.mock("os-name", () => ({ default: () => "Linux" }))
vi.mock("../../../utils/shell", () => ({ getShell: () => "/bin/zsh" }))

vi.mock("vscode", () => ({
	env: { language: "en" },
	workspace: {
		workspaceFolders: [{ uri: { fsPath: "/test/path" } }],
		getWorkspaceFolder: vi.fn().mockReturnValue({ uri: { fsPath: "/test/path" } }),
	},
	window: { activeTextEditor: undefined },
	EventEmitter: vi.fn().mockImplementation(function () {
		return { event: vi.fn(), fire: vi.fn(), dispose: vi.fn() }
	}),
}))

// The modes list needs the extension's settings directory; stub it to a fixed
// string so this file measures prompt ORDER, not the tester's mode inventory.
vi.mock("../sections/modes", () => ({
	getModesSection: vi.fn().mockReturnValue("====\n\nMODES\n\n- Test modes section"),
}))

// Memory reads MEMORY.md from the user's real home directory. Fixed bodies keep
// the numbers below reproducible on any machine.
//
// The two stubs are spelled out twice on purpose: `vi.mock` factories are
// hoisted above every const in this file, so the factory below cannot reference
// these names. The copies here are what the assertions locate in the built
// prompt; keep the two in step if either is edited. The index stub is stored
// trimmed, because the assembly trims every section before joining it.
const MEMORY_BODY_STUB = "# auto memory\n\nMemory behavioral body."
const MEMORY_INDEX_STUB = "Contents of MEMORY.md:\n\n- [Entry](file.md)"

vi.mock("../sections/memory", () => ({
	getMemorySection: vi.fn().mockResolvedValue("# auto memory\n\nMemory behavioral body."),
	getMemoryIndexSection: vi.fn().mockReturnValue("\nContents of MEMORY.md:\n\n- [Entry](file.md)"),
}))

// The compact profile has its own memory sections (sections/compact/memory.ts);
// fixed bodies for the same reason as above, spelled out twice for the same
// hoisting reason.
const COMPACT_MEMORY_BODY_STUB = "====\n\nMEMORY\n\nCompact memory instruction."
const COMPACT_MEMORY_INDEX_STUB = "MEMORY.md:\n- [Entry](file.md)"

vi.mock("../sections/compact/memory", () => ({
	getCompactMemorySection: vi.fn().mockResolvedValue("====\n\nMEMORY\n\nCompact memory instruction."),
	getCompactMemoryIndexSection: vi.fn().mockReturnValue("MEMORY.md:\n- [Entry](file.md)"),
}))

vi.mock("../../../services/code-index/manager", () => ({
	CodeIndexManager: {
		getInstance: vi.fn(() => ({
			isFeatureEnabled: true,
			isFeatureConfigured: true,
			isInitialized: true,
		})),
	},
}))

import type OpenAI from "openai"
import type * as vscode from "vscode"

import type { ModeConfig, ProviderSettings } from "@tumble-code/types"

import type { McpHub } from "../../../services/mcp/McpHub"
import type { ClineProvider } from "../../webview/ClineProvider"
import { buildNativeToolsArrayWithRestrictions } from "../../task/build-tools"
import { SYSTEM_PROMPT, STABLE_PROMPT_OPENER } from "../system"
import { COMPACT_PROMPT_OPENER } from "../sections/compact"
import { getThinkingSummarySection } from "../sections/thinking-summary"
import type { SystemPromptSettings } from "../types"

/** Two servers, each with a tool and a resource, so every MCP prompt path has something to say. */
const mcpHubWithServers = {
	getServers: () => [
		{
			name: "docs-server",
			disabled: false,
			resources: [{ uri: "docs://index", name: "Docs index" }],
			tools: [{ name: "lookup", description: "Look a symbol up.", inputSchema: { type: "object" } }],
		},
		{
			name: "build-server",
			disabled: false,
			resources: [],
			tools: [{ name: "compile", description: "Compile the project.", inputSchema: { type: "object" } }],
		},
	],
	isConnecting: false,
	dispose: async () => {},
} as unknown as McpHub

const baseSettings: SystemPromptSettings = {
	todoListEnabled: true,
	useAgentRules: false,
	newTaskRequireTodos: false,
}

/**
 * The modes whose prompts must share the stable head.
 *
 * Orchestrator is in the list on purpose: it is the ONLY built-in mode here
 * without the `mcp` group, so a code-to-orchestrator switch is the real worst
 * case (the two prompts part company at the MCP SERVERS section, the first
 * entry of the variable tail). Leaving it out would have measured a shared
 * prefix that no orchestrator flow ever gets.
 */
const MODES = ["code", "architect", "ask", "debug", "orchestrator"] as const

/**
 * Extra inputs the opener-contract tests need and the byte-stability tests do
 * not. Kept in a bag so the positional calls above stay readable.
 *
 * `language` is deliberately distinguishable from "absent": passing
 * `{ language: undefined }` forwards undefined to SYSTEM_PROMPT so the default
 * path (`formatLanguage(vscode.env.language)`) runs, which is what the
 * USER'S CUSTOM INSTRUCTIONS guard test needs to exercise.
 */
type PromptExtras = { customModes?: ModeConfig[]; language?: string }

async function buildPrompt(
	mode: string,
	settings: SystemPromptSettings = baseSettings,
	mcpHub: McpHub | undefined = mcpHubWithServers,
	experiments: Record<string, boolean> = {},
	extras: PromptExtras = {},
): Promise<string> {
	return SYSTEM_PROMPT({
		memoryIndex: "",
		cwd: "/test/path",
		mcpHub,
		mode: mode as never,
		customModes: extras.customModes,
		experiments,
		language: "language" in extras ? extras.language : "en",
		settings,
	})
}

function commonPrefixLength(a: string, b: string): number {
	const max = Math.min(a.length, b.length)
	let i = 0
	while (i < max && a[i] === b[i]) {
		i++
	}
	return i
}

/**
 * Markers for the stable head, in the order they must appear. Every one of them
 * is mode-independent; anything mode-dependent belongs after them.
 */
const STABLE_HEAD_MARKERS = [
	STABLE_PROMPT_OPENER,
	"====\n\nMARKDOWN RULES",
	"====\n\nTOOL USE",
	"# Tool Use Guidelines",
	"# Output Efficiency",
	"====\n\nOBJECTIVE",
	"====\n\nDOING TASKS",
	"====\n\nCAPABILITIES",
	"====\n\nSYSTEM INFORMATION",
	MEMORY_BODY_STUB,
	MEMORY_INDEX_STUB,
]

/** Markers for the variable tail, in the order they must appear. */
const VARIABLE_TAIL_MARKERS = [
	"====\n\nMCP SERVERS",
	"====\n\nMODES",
	"====\n\nRULES",
	"====\n\nMODE\n\n",
	"====\n\nUSER'S CUSTOM INSTRUCTIONS",
]

describe("system prompt byte stability", () => {
	it.each(MODES)("builds byte-identical prompts twice for %s mode", async (mode) => {
		const first = await buildPrompt(mode)
		const second = await buildPrompt(mode)

		// strictEqual, not toEqual: one differing byte is a cache miss.
		expect(second).toStrictEqual(first)
	})

	it.each(MODES)("builds byte-identical prompts twice for %s mode with the slim toolset on", async (mode) => {
		const slim: SystemPromptSettings = { ...baseSettings, slimToolset: true }
		const first = await buildPrompt(mode, slim)
		const second = await buildPrompt(mode, slim)

		expect(second).toStrictEqual(first)
	})

	it("keeps the two slim settings apart while each stays stable", async () => {
		const slimOn = await buildPrompt("code", { ...baseSettings, slimToolset: true })
		const slimOff = await buildPrompt("code", { ...baseSettings, slimToolset: false })

		// Each build is reproducible...
		expect(await buildPrompt("code", { ...baseSettings, slimToolset: true })).toStrictEqual(slimOn)
		expect(await buildPrompt("code", { ...baseSettings, slimToolset: false })).toStrictEqual(slimOff)

		// ...and the slim profile really does drop the MCP text, so the two are
		// not accidentally the same string (which would make this test vacuous).
		expect(slimOn).not.toEqual(slimOff)
		expect(slimOn).not.toContain("MCP servers")
		expect(slimOff).toContain("MCP servers")
	})

	it("puts the whole stable head before the first byte that varies", async () => {
		const slimOn = await buildPrompt("code", { ...baseSettings, slimToolset: true })
		const slimOff = await buildPrompt("code", { ...baseSettings, slimToolset: false })

		const shared = slimOn.slice(0, commonPrefixLength(slimOn, slimOff))

		for (const marker of STABLE_HEAD_MARKERS) {
			expect(shared).toContain(marker)
		}
	})
})

describe("system prompt common prefix across modes", () => {
	/**
	 * Floor for the prefix two different modes share, in bytes, MEASURED WITH AN
	 * MCP HUB CONNECTED, which is what `buildPrompt` does by default.
	 *
	 * The hub matters. With no server connected, MCP SERVERS is empty for every
	 * mode and the shared region runs on through MODES and RULES. With a hub
	 * connected the worst pair is any mode vs orchestrator: orchestrator has no
	 * `mcp` group, so the two prompts part company at the MCP SERVERS section and
	 * share 9915 bytes, which is the stable head plus its trailing separator. That
	 * worst case is the number this floor guards, because it is the one an
	 * orchestrator flow actually pays. Before WS-F the same measurement gave 17
	 * bytes.
	 *
	 * MEASUREMENT LOG, all numbers from the same pairwise loop below:
	 *
	 *   8252  WS-F, when the stable head first landed.
	 *   8186  opener reword v1: the old sentence promised the conditional
	 *         "Mode-specific Instructions" block, and dropping that promise cost
	 *         66 bytes (8252 - 66 = 8186).
	 *   8196  opener reword v2: the conditional phrasing "if it has
	 *         any" and the single-referent bindingness clause add 10 bytes back
	 *         (8186 + 10 = 8196). The no-hub figure moved by the same 10, from
	 *         11618 to 11628, because nothing but the opener changed.
	 *   8109  measured again before the next change: later head edits had moved
	 *         the worst pair without touching this log, staying above the floor.
	 *   7630  the TOOL USE rule asking for \uXXXX escapes of non-ASCII text is
	 *         deleted (8109 - 479 = 7630): models escaped the backslash too and
	 *         users saw "wy\u0142\u0105cznie" instead of the letters. The floor
	 *         drops from 8000 to 7400 with it, a deliberate shortening of the
	 *         stable head.
	 *   9915  the DOING TASKS section (engineering defaults) joins the head
	 *         after OBJECTIVE: 2283 bytes plus its separator (7630 + 2285 =
	 *         9915). The floor rises from 7400 to 9680.
	 *
	 * HOW TO UPDATE THIS NUMBER LEGITIMATELY: it may only ever go UP, unless a PR
	 * deliberately shortens a stable-head section (deleting text, moving a section
	 * into the tail because it turned out to be mode-dependent). Lowering it
	 * because "the test broke" hides exactly the regression this file exists to
	 * catch: something mode-dependent creeping into the head. The floor never
	 * follows head TEXT edits, only deleted sections. The remaining gap to the
	 * measured 9915 is 235 bytes, kept so ordinary edits to head text (a reworded
	 * rule) do not fail the suite; the computed assertion below, not this floor,
	 * is the real guard.
	 */
	const MIN_SHARED_PREFIX_BYTES = 9680

	it("shares at least the stable head between every pair of modes", async () => {
		const prompts = new Map<string, string>()
		for (const mode of MODES) {
			prompts.set(mode, await buildPrompt(mode))
		}

		for (const mode of MODES) {
			expect(prompts.get(mode)!.startsWith(STABLE_PROMPT_OPENER)).toBe(true)
		}

		for (let i = 0; i < MODES.length; i++) {
			for (let j = i + 1; j < MODES.length; j++) {
				const a = prompts.get(MODES[i])!
				const b = prompts.get(MODES[j])!
				const shared = commonPrefixLength(a, b)

				expect(shared).toBeGreaterThanOrEqual(MIN_SHARED_PREFIX_BYTES)

				// The contractual assertion: the shared region covers the whole
				// stable head, computed from where the head's last section (the
				// memory index) ends rather than from a hardcoded offset.
				const headEnd = a.indexOf(MEMORY_INDEX_STUB) + MEMORY_INDEX_STUB.length
				expect(headEnd).toBeGreaterThan(0)
				expect(shared).toBeGreaterThanOrEqual(headEnd)

				// ...and every head section really is inside it.
				const sharedText = a.slice(0, shared)
				for (const marker of STABLE_HEAD_MARKERS) {
					expect(sharedText).toContain(marker)
				}

				// The prompts do eventually diverge: without this the pair could
				// be identical and the assertions above would be vacuous.
				expect(shared).toBeLessThan(Math.min(a.length, b.length))
			}
		}
	})

	it("shares more than the head between modes that agree about MCP", async () => {
		// Control for the test above: the 7630-byte worst case is caused by the
		// MCP group difference, not by the head being short. Two modes that both
		// carry the `mcp` group keep sharing well past it.
		const code = await buildPrompt("code")
		const debug = await buildPrompt("debug")
		const shared = commonPrefixLength(code, debug)

		expect(shared).toBeGreaterThan(code.indexOf("====\n\nRULES"))
	})
})

describe("stable opener points only at sections that exist", () => {
	/**
	 * The opener is one constant string shared by every mode, so every promise it
	 * makes has to hold in every mode. It cannot say "see section X" unless X is
	 * rendered unconditionally.
	 *
	 * The block that broke this rule was "Mode-specific Instructions". It renders
	 * only when the mode has non-empty `customInstructions`, and the default
	 * `code` mode has none, so the old opener sent the most-used mode of all to a
	 * section that is not in its prompt. Hence the explicit negative assertion
	 * below: naming that block again must fail this suite.
	 */
	const OPENER_NAMED_SECTIONS = [
		{ nameInOpener: "MODE section", header: "====\n\nMODE\n\n" },
		{ nameInOpener: "USER'S CUSTOM INSTRUCTIONS", header: "====\n\nUSER'S CUSTOM INSTRUCTIONS" },
	]

	it("names sections that the opener really contains", () => {
		// Guards the fixture itself: if a reword drops one of these phrases the
		// per-mode assertions below would silently stop testing anything.
		for (const { nameInOpener } of OPENER_NAMED_SECTIONS) {
			expect(STABLE_PROMPT_OPENER).toContain(nameInOpener)
		}
	})

	it("does not promise the conditional Mode-specific Instructions block", () => {
		// `code` has no customInstructions, so this block is absent there. An
		// unconditional pointer to it is a lie in the default mode.
		expect(STABLE_PROMPT_OPENER).not.toContain("Mode-specific Instructions")
	})

	it("does not claim the mode is defined at the end of the prompt", () => {
		// MODE is the fifth of seven tail sections; two more render after it.
		expect(STABLE_PROMPT_OPENER).not.toContain("at the end of this prompt")
	})

	it("phrases the mode's own instructions conditionally", () => {
		// The "Mode-specific Instructions" block is conditional, so the pointer at
		// it must be too. Anything that reads as a promise ("your mode's
		// instructions ARE inside...") is the original defect in new words, so the
		// conditional marker is asserted positively rather than by listing bad
		// phrasings.
		expect(STABLE_PROMPT_OPENER).toContain("if it has any")
	})

	it("makes no universal claim about where mode-scoped content lives", () => {
		// An earlier opener said "any mode-specific rules for you appear inside
		// USER'S CUSTOM INSTRUCTIONS". That is a universal claim with a
		// counterexample in the same prompt: AVAILABLE SKILLS is filtered per mode
		// (sections/skills.ts) and so also carries mode-scoped content. The opener
		// may say where the mode's OWN instructions go; it may not say that is the
		// only place anything mode-scoped can be.
		expect(STABLE_PROMPT_OPENER).not.toContain("any mode-specific rules")
		expect(STABLE_PROMPT_OPENER).not.toMatch(/\ball mode\b/i)
	})

	it("states bindingness with a referent that is never empty", () => {
		// "Both are binding on you" pointed at the two destinations, and one of
		// them (the mode's own instructions) is empty in `code` mode, so a weak
		// model was told that an absent thing bound it. Bindingness now attaches
		// to "your mode", which every prompt has.
		expect(STABLE_PROMPT_OPENER).toContain("is binding on you")
		expect(STABLE_PROMPT_OPENER).not.toContain("Both are binding")

		// The mandatory force survives the reword: a weak model must not be able
		// to read the opener as advice.
		expect(STABLE_PROMPT_OPENER).not.toMatch(/\b(should|may|try to|consider|where possible)\b/i)
	})

	it("stays one plain-ASCII constant of at most two sentences", () => {
		// The string is the shared KV-cache prefix of every request, so it must be
		// byte-stable and free of characters a tokenizer or a terminal may mangle.
		expect(STABLE_PROMPT_OPENER).toMatch(/^[\x20-\x7E]+$/)
		// En dash and em dash, written as escapes so this file stays ASCII too.
		expect(STABLE_PROMPT_OPENER).not.toMatch(/[\u2013\u2014]/)
		expect(STABLE_PROMPT_OPENER.split(". ").length).toBeLessThanOrEqual(2)
	})

	it.each(MODES)("delivers every section the opener names, in %s mode", async (mode) => {
		const prompt = await buildPrompt(mode)

		expect(prompt.startsWith(STABLE_PROMPT_OPENER)).toBe(true)

		for (const { header } of OPENER_NAMED_SECTIONS) {
			expect(prompt, `opener names a section absent from the ${mode} prompt: ${header}`).toContain(header)
		}

		// The mutation guard, stated as an implication so it survives rewording:
		// whatever the opener names must be in the prompt. Re-adding the old
		// sentence makes this fail for `code`, which has no customInstructions.
		if (STABLE_PROMPT_OPENER.includes("Mode-specific Instructions")) {
			expect(prompt).toContain("Mode-specific Instructions:")
		}
	})

	it("proves the block really is absent for code and present for orchestrator", async () => {
		// Without this the implication above could be vacuous for a different
		// reason than the one it documents.
		const code = await buildPrompt("code")
		const orchestrator = await buildPrompt("orchestrator")

		expect(code).not.toContain("Mode-specific Instructions:")
		expect(orchestrator).toContain("Mode-specific Instructions:")
	})

	/**
	 * The five built-in modes are not the whole population. A user's custom mode
	 * (custom_modes.yaml or .roomodes) takes a completely different path through
	 * `getModeSelection`: it is used ENTIRELY, with no merge against a built-in
	 * mode, so its `roleDefinition` is the only thing that can fill the MODE
	 * section. That is precisely the path the opener's first promise depends on,
	 * and it is the path `modeConfigSchema.roleDefinition` being trim-aware
	 * protects.
	 */
	const customModeWithInstructions: ModeConfig = {
		slug: "release-manager",
		name: "Release Manager",
		roleDefinition: "You are Tumble Code in Release Manager mode. You cut releases and write changelogs.",
		customInstructions: "Always read CHANGELOG.md before proposing a version bump.",
		groups: ["read", "edit", "command"],
		source: "project",
	}

	const customModeWithoutInstructions: ModeConfig = {
		slug: "note-taker",
		name: "Note Taker",
		roleDefinition: "You are Tumble Code in Note Taker mode. You summarize what the team decided.",
		groups: ["read"],
		source: "global",
	}

	it.each([
		["with customInstructions", customModeWithInstructions],
		["without customInstructions", customModeWithoutInstructions],
	])("delivers every section the opener names, in a custom mode %s", async (_label, customMode) => {
		const prompt = await buildPrompt(
			customMode.slug,
			baseSettings,
			mcpHubWithServers,
			{},
			{
				customModes: [customMode],
			},
		)

		expect(prompt.startsWith(STABLE_PROMPT_OPENER)).toBe(true)

		for (const { header } of OPENER_NAMED_SECTIONS) {
			expect(prompt, `opener names a section absent from the ${customMode.slug} prompt: ${header}`).toContain(
				header,
			)
		}

		// Not vacuous: the MODE section really carries THIS mode's role, not the
		// default mode's, so the assertion above is about the custom mode.
		expect(prompt).toContain(`====\n\nMODE\n\n${customMode.roleDefinition}`)

		// And the conditional destination behaves exactly as the opener's "if it
		// has any" says it does.
		if (customMode.customInstructions) {
			expect(prompt).toContain(`Mode-specific Instructions:\n${customMode.customInstructions}`)
		} else {
			expect(prompt).not.toContain("Mode-specific Instructions:")
		}
	})

	it("keeps the opener byte-identical for a custom mode", async () => {
		// The opener is a constant, so a custom mode must not shift it by a byte:
		// switching from a built-in mode to a user's own mode has to keep the
		// cached prefix.
		const builtIn = await buildPrompt("code")
		const custom = await buildPrompt(
			"release-manager",
			baseSettings,
			mcpHubWithServers,
			{},
			{
				customModes: [customModeWithInstructions],
			},
		)

		expect(custom.slice(0, STABLE_PROMPT_OPENER.length)).toBe(builtIn.slice(0, STABLE_PROMPT_OPENER.length))
		expect(commonPrefixLength(builtIn, custom)).toBeGreaterThanOrEqual(STABLE_PROMPT_OPENER.length)
	})
})

describe("USER'S CUSTOM INSTRUCTIONS is unconditional", () => {
	/**
	 * WHY THIS GUARD EXISTS.
	 *
	 * The opener tells every model, in every mode, that its own instructions
	 * "appear inside USER'S CUSTOM INSTRUCTIONS". That header is emitted only
	 * when `addCustomInstructions` collected at least one section
	 * (sections/custom-instructions.ts: the header is wrapped in
	 * `joinedSections ? ... : ""`). Every contributing section is optional except
	 * one: the Language Preference entry, which is pushed whenever
	 * `options.language` is truthy, and `system.ts` always supplies a language
	 * (`language ?? formatLanguage(vscode.env.language)`, and `formatLanguage`
	 * falls back to "en" rather than to ""). So the header is unconditional
	 * TODAY, by that single thread.
	 *
	 * If someone ever puts the Language Preference entry behind a setting, or
	 * lets an empty language through, this test must go red: at that moment the
	 * opener starts naming a section that a bare workspace does not have, which
	 * is the exact defect the previous round removed from the opener. The test is
	 * therefore not testing the language feature; it is testing the opener's
	 * second promise, and it is deliberately placed next to the opener contract.
	 */
	it("renders the header with every optional custom-instruction input absent", async () => {
		// Nothing optional is supplied: no global instructions, no
		// customModePrompts, no rooIgnoreInstructions, AGENTS.md off, `code` has
		// no customInstructions of its own, the cwd has no .roo rules, and the
		// language argument is left undefined so the DEFAULT path runs rather
		// than a hardcoded "en" from this harness.
		const prompt = await buildPrompt("code", baseSettings, mcpHubWithServers, {}, { language: undefined })

		expect(prompt).toContain("====\n\nUSER'S CUSTOM INSTRUCTIONS")

		// Non-vacuity: the header is there for exactly one reason, so the test
		// really is pinned to the Language Preference thread and not to some
		// other section that happened to render.
		expect(prompt).toContain("Language Preference:")
		expect(prompt).not.toContain("Global Instructions:")
		expect(prompt).not.toContain("Mode-specific Instructions:")
		expect(prompt).not.toContain("Rules:\n\n")
	})

	it("renders the header for a custom mode with nothing but a role definition", async () => {
		// The same guarantee on the custom-mode path, where the mode contributes
		// no instructions of its own at all.
		const bareCustomMode: ModeConfig = {
			slug: "bare-mode",
			name: "Bare Mode",
			roleDefinition: "You are Tumble Code in Bare Mode.",
			groups: ["read"],
		}

		const prompt = await buildPrompt(
			"bare-mode",
			baseSettings,
			mcpHubWithServers,
			{},
			{
				customModes: [bareCustomMode],
				language: undefined,
			},
		)

		expect(prompt).toContain("====\n\nUSER'S CUSTOM INSTRUCTIONS")
		expect(prompt).toContain("Language Preference:")
	})
})

describe("system prompt section order", () => {
	it("emits every stable-head section before every variable-tail section", async () => {
		const prompt = await buildPrompt("code")

		const headIndexes = STABLE_HEAD_MARKERS.map((marker) => {
			const index = prompt.indexOf(marker)
			expect(index, `stable-head marker missing: ${marker}`).toBeGreaterThan(-1)
			return index
		})
		const tailIndexes = VARIABLE_TAIL_MARKERS.map((marker) => {
			const index = prompt.indexOf(marker)
			expect(index, `variable-tail marker missing: ${marker}`).toBeGreaterThan(-1)
			return index
		})

		// Head sections in the documented order.
		for (let i = 1; i < headIndexes.length; i++) {
			expect(headIndexes[i]).toBeGreaterThan(headIndexes[i - 1])
		}

		// Tail sections in the documented order.
		for (let i = 1; i < tailIndexes.length; i++) {
			expect(tailIndexes[i]).toBeGreaterThan(tailIndexes[i - 1])
		}

		// No tail section may start before the head has finished.
		expect(Math.min(...tailIndexes)).toBeGreaterThan(Math.max(...headIndexes))
	})

	it("puts TOOLS IN THIS MODE in the tail for orchestrator and omits it for code", async () => {
		// The section is mode-dependent (orchestrator has `groups: []`), so it
		// must start after the whole stable head and never touch code's bytes.
		const orchestrator = await buildPrompt("orchestrator")
		const code = await buildPrompt("code")

		const sectionIndex = orchestrator.indexOf("====\n\nTOOLS IN THIS MODE")
		expect(sectionIndex).toBeGreaterThan(-1)
		for (const marker of STABLE_HEAD_MARKERS) {
			expect(orchestrator.indexOf(marker)).toBeLessThan(sectionIndex)
		}
		expect(sectionIndex).toBeLessThan(orchestrator.indexOf("====\n\nMODES"))
		expect(code).not.toContain("TOOLS IN THIS MODE")
	})

	it("puts the deferred-tools catalog last of all", async () => {
		// The catalog is the only section that shrinks WITHIN a conversation:
		// every `tools_load` materialization removes an entry. Anything printed
		// after it would be re-prefilled on the next request, so nothing may be.
		const prompt = await buildPrompt("code", baseSettings, mcpHubWithServers, { deferredTools: true })

		const catalogIndex = prompt.indexOf("# Deferred tools (load on demand)")
		expect(catalogIndex).toBeGreaterThan(-1)

		for (const marker of [...STABLE_HEAD_MARKERS, ...VARIABLE_TAIL_MARKERS]) {
			expect(prompt.indexOf(marker), `section printed after the catalog: ${marker}`).toBeLessThan(catalogIndex)
		}
	})

	it("matches the canonical full-prompt snapshot", async () => {
		// Regression guard: an accidental reorder shows up as a reviewable diff.
		// Regenerate with `npx vitest run -u src/core/prompts/__tests__/prefix-stability.spec.ts`
		// and state the KV-cache effect of the change in the commit message.
		const prompt = await buildPrompt("code")

		await expect(prompt).toMatchFileSnapshot("./__snapshots__/prefix-stability/canonical-code-prompt.snap")
	})
})

describe("MCP server ordering is independent of connection order", () => {
	/**
	 * `McpHub.getServers()` returns connection order, and a server that
	 * reconnects (config edit, file watcher, manual restart) is deleted and
	 * re-appended, so it jumps to the end. Both the prompt and the advertised
	 * tools array must be blind to that.
	 */
	const serverA = {
		name: "alpha-server",
		disabled: false,
		resources: [{ uri: "alpha://index", name: "Alpha index" }],
		tools: [{ name: "ping", description: "Ping alpha.", inputSchema: { type: "object" } }],
	}
	const serverB = {
		name: "zeta-server",
		disabled: false,
		resources: [{ uri: "zeta://index", name: "Zeta index" }],
		tools: [{ name: "scan", description: "Scan zeta.", inputSchema: { type: "object" } }],
	}

	const hubReturning = (servers: unknown[]) =>
		({
			getServers: () => servers,
			isConnecting: false,
			dispose: async () => {},
		}) as unknown as McpHub

	const forwardHub = hubReturning([serverA, serverB])
	const reversedHub = hubReturning([serverB, serverA])

	it("builds the same prompt whichever order the hub lists its servers in", async () => {
		// `deferredTools` on, so the catalog actually names the servers: with it
		// off the prompt mentions no server at all and the test would be vacuous.
		const forward = await buildPrompt("code", baseSettings, forwardHub, { deferredTools: true })
		const reversed = await buildPrompt("code", baseSettings, reversedHub, { deferredTools: true })

		expect(reversed).toStrictEqual(forward)
		expect(forward).toContain("alpha-server")
		expect(forward).toContain("zeta-server")
	})

	it("advertises the same tools array whichever order the hub lists its servers in", async () => {
		const namesFor = async (hub: McpHub): Promise<string[]> => {
			const provider = { getMcpHub: () => hub, context: {} as unknown } as unknown as ClineProvider
			const result = await buildNativeToolsArrayWithRestrictions({
				provider,
				cwd: "/test/path",
				mode: "code",
				customModes: undefined,
				experiments: {},
				apiConfiguration: { apiProvider: "openai" },
				webToolsEnabled: true,
			})
			return result.tools.map((tool) => (tool as OpenAI.Chat.ChatCompletionFunctionTool).function.name)
		}

		const forward = await namesFor(forwardHub)
		const reversed = await namesFor(reversedHub)

		expect(reversed).toEqual(forward)
		// Not vacuous: both servers really are advertised, alpha before zeta.
		const alphaIndex = forward.findIndex((name) => name.includes("alpha-server"))
		const zetaIndex = forward.findIndex((name) => name.includes("zeta-server"))
		expect(alphaIndex).toBeGreaterThan(-1)
		expect(zetaIndex).toBeGreaterThan(alphaIndex)
	})
})

describe("advertised tool array order", () => {
	/**
	 * The tools array is part of the request prefix for providers that cache tool
	 * schemas, so its order must be a pure function of the configuration too.
	 */
	async function buildToolNames(apiConfiguration: ProviderSettings, mode = "code"): Promise<string[]> {
		const provider = {
			getMcpHub: () => mcpHubWithServers,
			context: {} as unknown,
		} as unknown as ClineProvider

		const result = await buildNativeToolsArrayWithRestrictions({
			provider,
			cwd: "/test/path",
			mode,
			customModes: undefined,
			experiments: {},
			apiConfiguration,
			webToolsEnabled: true,
		})

		return result.tools.map((tool) => (tool as OpenAI.Chat.ChatCompletionFunctionTool).function.name)
	}

	it("advertises the same tools in the same order for a fixed config", async () => {
		const first = await buildToolNames({ apiProvider: "openai" })
		const second = await buildToolNames({ apiProvider: "openai" })

		expect(second).toEqual(first)
		// Not vacuous: the array really carries the native tools and both MCP servers.
		expect(first).toContain("read_file")
		expect(first.filter((name) => name.includes("docs-server")).length).toBe(1)
		expect(first.filter((name) => name.includes("build-server")).length).toBe(1)
	})

	it("advertises the same tools in the same order for a fixed slim config", async () => {
		const first = await buildToolNames({ apiProvider: "openai", slimToolset: true })
		const second = await buildToolNames({ apiProvider: "openai", slimToolset: true })

		expect(second).toEqual(first)
		expect(first.some((name) => name.includes("docs-server"))).toBe(false)
	})
})

describe("compact profile: its own stable head", () => {
	/**
	 * A compact profile (`compactProfile: true`, see
	 * ai_plans/archive/2026-10/2026-10-10_20-07_compact-a-prompt.md) builds a different, much
	 * shorter prompt. It differs from the long prompt from the first byte, which
	 * costs nothing: one profile always gets the same kind of prompt. What matters
	 * is the same contract as above, inside the compact family: the compact head
	 * is byte-stable and shared by every mode, so a mode switch on a local
	 * llama.cpp server keeps its KV cache.
	 */
	const compact: SystemPromptSettings = { ...baseSettings, compactProfile: true }

	const COMPACT_HEAD_MARKERS = [
		COMPACT_PROMPT_OPENER,
		"====\n\nTOOLS\n\n",
		"====\n\nEDITING FILES",
		"====\n\nDATES",
		"====\n\nRULES",
		"====\n\nSYSTEM INFORMATION",
		COMPACT_MEMORY_BODY_STUB,
		COMPACT_MEMORY_INDEX_STUB,
	]

	const COMPACT_TAIL_MARKERS = ["====\n\nMODES", "====\n\nMODE\n\n", "====\n\nUSER'S CUSTOM INSTRUCTIONS"]

	it.each(MODES)("builds byte-identical compact prompts twice for %s mode", async (mode) => {
		const first = await buildPrompt(mode, compact)
		const second = await buildPrompt(mode, compact)

		expect(second).toStrictEqual(first)
	})

	it("shares the whole compact head, and the modes list after it, between every pair of modes", async () => {
		const prompts = new Map<string, string>()
		for (const mode of MODES) {
			prompts.set(mode, await buildPrompt(mode, compact))
		}

		for (let i = 0; i < MODES.length; i++) {
			for (let j = i + 1; j < MODES.length; j++) {
				const a = prompts.get(MODES[i])!
				const b = prompts.get(MODES[j])!
				const shared = commonPrefixLength(a, b)
				const sharedText = a.slice(0, shared)

				const headEnd = a.indexOf(COMPACT_MEMORY_INDEX_STUB) + COMPACT_MEMORY_INDEX_STUB.length
				expect(headEnd).toBeGreaterThan(COMPACT_MEMORY_INDEX_STUB.length)
				expect(shared).toBeGreaterThanOrEqual(headEnd)
				for (const marker of COMPACT_HEAD_MARKERS) {
					expect(sharedText).toContain(marker)
				}

				// The modes list is the same for every mode, so it opens the tail and
				// stays cached too; its last line is inside the shared region.
				expect(sharedText).toContain("====\n\nMODES")
				expect(sharedText).toContain("\n- orchestrator: ")

				// Not vacuous: the two prompts do diverge.
				expect(shared).toBeLessThan(Math.min(a.length, b.length))
			}
		}
	})

	it("emits every compact head section before every compact tail section, in order", async () => {
		const prompt = await buildPrompt("ask", compact)

		const indexes = [...COMPACT_HEAD_MARKERS, ...COMPACT_TAIL_MARKERS].map((marker) => {
			const index = prompt.indexOf(marker)
			expect(index, `compact marker missing: ${marker}`).toBeGreaterThan(-1)
			return index
		})
		for (let i = 1; i < indexes.length; i++) {
			expect(indexes[i]).toBeGreaterThan(indexes[i - 1])
		}

		// TOOLS IN THIS MODE is mode-dependent: after the modes list, before MODE.
		const limits = prompt.indexOf("====\n\nTOOLS IN THIS MODE")
		expect(limits).toBeGreaterThan(prompt.indexOf("====\n\nMODES"))
		expect(limits).toBeLessThan(prompt.indexOf("====\n\nMODE\n\n"))
	})

	it("keeps per-profile and per-request inputs out of the compact head", async () => {
		const plain = await buildPrompt("code", compact)
		const variants = [
			await buildPrompt("code", { ...compact, isStealthModel: true }),
			await buildPrompt("code", { ...compact, removedTools: ["switch_mode"] }),
			await buildPrompt("code", compact, mcpHubWithServers, {}, { language: "pl" }),
			await buildPrompt("code", compact, mcpHubWithServers, { deferredTools: true }),
		]
		const headEnd = plain.indexOf(COMPACT_MEMORY_INDEX_STUB) + COMPACT_MEMORY_INDEX_STUB.length

		for (const variant of variants) {
			expect(commonPrefixLength(plain, variant)).toBeGreaterThanOrEqual(headEnd)
		}
	})

	it("ignores the slim flags: compact supersedes slim", async () => {
		const plain = await buildPrompt("code", compact)
		const withSlim = await buildPrompt("code", { ...compact, slimToolset: true, slimHidesMcp: true })

		expect(withSlim).toStrictEqual(plain)
	})

	it("differs from the long prompt, and each stays stable on its own", async () => {
		const compactPrompt = await buildPrompt("code", compact)
		const longPrompt = await buildPrompt("code", { ...baseSettings, compactProfile: false })

		expect(compactPrompt.startsWith(COMPACT_PROMPT_OPENER)).toBe(true)
		expect(longPrompt.startsWith(STABLE_PROMPT_OPENER)).toBe(true)
		expect(compactPrompt).not.toContain(STABLE_PROMPT_OPENER)
		expect(compactPrompt.length).toBeLessThan(longPrompt.length)
		expect(await buildPrompt("code", { ...baseSettings, compactProfile: false })).toStrictEqual(longPrompt)
	})

	it("keeps the compact opener one plain-ASCII constant", () => {
		expect(COMPACT_PROMPT_OPENER).toMatch(/^[\x20-\x7E]+$/)
		expect(COMPACT_PROMPT_OPENER).toContain("MODE section")
		expect(COMPACT_PROMPT_OPENER).toContain("USER'S CUSTOM INSTRUCTIONS")
	})

	it.each(MODES)("delivers both sections the compact opener names, in %s mode", async (mode) => {
		// The language argument is left undefined so the default path runs, as in
		// the USER'S CUSTOM INSTRUCTIONS guard above.
		const prompt = await buildPrompt(mode, compact, mcpHubWithServers, {}, { language: undefined })

		expect(prompt.startsWith(COMPACT_PROMPT_OPENER)).toBe(true)
		expect(prompt).toContain("====\n\nMODE\n\n")
		expect(prompt).toContain("====\n\nUSER'S CUSTOM INSTRUCTIONS")
	})
})

describe("terminal display section (CLI terminal UI only)", () => {
	const MARKDOWN_RULES = "====\n\nMARKDOWN RULES"
	const TERMINAL_DISPLAY = "====\n\nTERMINAL DISPLAY"

	it("is absent when the prompt is not built for the CLI's terminal UI", async () => {
		expect(await buildPrompt("code")).not.toContain(TERMINAL_DISPLAY)
	})

	it("follows MARKDOWN RULES and stays in the head every mode shares", async () => {
		const settings: SystemPromptSettings = { ...baseSettings, cliDisplay: "images" }
		const prompts = await Promise.all(MODES.map((mode) => buildPrompt(mode, settings)))
		const code = prompts[0]!
		const sectionStart = code.indexOf(TERMINAL_DISPLAY)

		expect(sectionStart).toBeGreaterThan(code.indexOf(MARKDOWN_RULES))
		for (const prompt of prompts.slice(1)) {
			expect(commonPrefixLength(code, prompt)).toBeGreaterThan(sectionStart + TERMINAL_DISPLAY.length)
		}
	})

	it("is in the compact profile's head too, after its rules", async () => {
		const prompt = await buildPrompt("code", { ...baseSettings, compactProfile: true, cliDisplay: "text" })

		expect(prompt.indexOf(TERMINAL_DISPLAY)).toBeGreaterThan(prompt.indexOf("====\n\nRULES"))
		expect(prompt).toContain("cannot show images")
	})
})

describe("thinking summary section (thinking blocks collapsed in the UI)", () => {
	const THINKING_SUMMARY = "====\n\nPROGRESS SENTENCE"

	it("is absent while the UI shows thinking", async () => {
		expect(await buildPrompt("code", { ...baseSettings, reasoningCollapsed: false })).not.toContain(
			THINKING_SUMMARY,
		)
	})

	it.each([
		["long", false, MEMORY_INDEX_STUB],
		["compact", true, COMPACT_MEMORY_INDEX_STUB],
	])("opens the %s tail and stays in the prefix every mode shares", async (_name, compactProfile, headEnd) => {
		const settings: SystemPromptSettings = { ...baseSettings, compactProfile, reasoningCollapsed: true }
		const prompts = await Promise.all(MODES.map((mode) => buildPrompt(mode, settings)))
		const code = prompts[0]!
		const sectionStart = code.indexOf(THINKING_SUMMARY)

		expect(sectionStart).toBeGreaterThan(code.indexOf(headEnd))
		expect(code.indexOf("====\n\nMODES")).toBeGreaterThan(sectionStart)
		for (const prompt of prompts.slice(1)) {
			expect(commonPrefixLength(code, prompt)).toBeGreaterThan(
				sectionStart + getThinkingSummarySection(true).length,
			)
		}
	})
})
