import * as vscode from "vscode"

import {
	type PromptComponent,
	type CustomModePrompts,
	type ModeConfig,
	formatLanguage,
	isCompactProfile,
} from "@tumble-code/types"

import { Mode, modes, defaultModeSlug, getModeBySlug, getGroupName, getModeSelection } from "../../shared/modes"
import { isEmpty } from "../../utils/object"

import type { SystemPromptOptions } from "./types"
import { slimToolsetHidesMcp } from "./tools/filter-tools-for-mode"
import {
	getRulesSection,
	getSystemInfoSection,
	getObjectiveSection,
	getDoingTasksSection,
	getSharedToolUseSection,
	getToolUseGuidelinesSection,
	getOutputEfficiencySection,
	getCapabilitiesSection,
	getMcpAvailabilitySection,
	getModeToolLimitsSection,
	getModesSection,
	addCustomInstructions,
	markdownFormattingSection,
	terminalDisplaySection,
	getSkillsSection,
	getDeferredToolsSection,
	getMemorySection,
	getMemoryIndexSection,
	getSubtaskSection,
	getThinkingSummarySection,
} from "./sections"
import {
	COMPACT_PROMPT_OPENER,
	getCompactToolsSection,
	getCompactEditingSection,
	getCompactDatesSection,
	getCompactRulesSection,
	getCompactSystemInfoSection,
	getCompactMemorySection,
	getCompactMemoryIndexSection,
	getCompactModesSection,
	getCompactModeToolLimitsSection,
	getCompactVendorConfidentialitySection,
} from "./sections/compact"

/**
 * The first bytes of every system prompt, in every mode, for every profile.
 *
 * Providers that cache by prompt prefix (llama.cpp locally, Z.ai/GLM and
 * DeepSeek-style prefix caches remotely) reuse a request's KV cache only up to
 * the first byte that differs. The mode's `roleDefinition` used to open the
 * prompt, so switching mode invalidated the cache from token 1. This opener is
 * a constant, and it names the sections where the mode's role and the mode's
 * rules really live, so a weak model still knows who it is and what it must do:
 * the pointer is load-bearing, not decorative.
 *
 * Both destinations are named on purpose. The MODE section carries only the
 * role definition; the mode's actual rulebook (a mode's `customInstructions`,
 * for example the orchestrator's delegation protocol) renders further down,
 * inside USER'S CUSTOM INSTRUCTIONS. A pointer that named only the MODE section
 * would send a weak model to two sentences of persona and leave it reading its
 * own protocol as a user's wish.
 *
 * Every claim here has to be true in EVERY mode, because the string is a
 * constant and cannot adapt. Four rules follow from that:
 *
 *  - The second destination is phrased conditionally ("if it has any"). The
 *    rulebook renders as a "Mode-specific Instructions" block only when the
 *    mode actually has `customInstructions`; the default `code` mode has none
 *    (see `DEFAULT_MODES` in packages/types/src/mode.ts and the guard in
 *    sections/custom-instructions.ts). An earlier version of this opener
 *    promised that block unconditionally and so pointed a weak model at a
 *    section that is absent for the most-used mode of all.
 *  - No universal quantifier. An earlier version said "ANY mode-specific rules
 *    for you appear inside USER'S CUSTOM INSTRUCTIONS", which is false as
 *    stated: AVAILABLE SKILLS also carries mode-scoped content (the list is
 *    filtered per mode, see sections/skills.ts). The sentence now claims only
 *    where the mode's OWN instructions go, which is true, instead of claiming
 *    that nothing mode-scoped lives anywhere else.
 *  - Bindingness has one unambiguous referent, "your mode". An earlier version
 *    ended with "Both are binding on you", whose two referents were the two
 *    destinations, and one of them (the mode's own instructions) can be empty
 *    in `code` mode, so the model was told an absent thing bound it.
 *  - The position is "later in this prompt", not "at the end": MODE is the
 *    fifth of seven tail sections, and USER'S CUSTOM INSTRUCTIONS plus the
 *    deferred-tools catalog render after it.
 *
 * The two destinations are always there. MODE renders for every schema-valid
 * mode, because `modeConfigSchema.roleDefinition` is trim-aware and rejects a
 * whitespace-only value that would otherwise trim to "" and drop the section.
 * One known residual door remains: a `customModePrompts` override goes through
 * `promptComponentSchema`, which does not trim, and a whitespace-only override
 * is truthy, so it wins in `getModeSelection` (src/shared/modes.ts) and drops
 * MODE. Unreachable from the settings UI (it trims before saving); reachable
 * only programmatically. Recorded in
 * ai_plans/archive/2026-08/2026-08-25_prefix-opener-review-fixes.md as a follow-up candidate.
 * USER'S CUSTOM INSTRUCTIONS renders unconditionally too, because the Language
 * Preference entry is always pushed into it (sections/custom-instructions.ts);
 * `prefix-stability.spec.ts` carries a guard test that fails if anyone puts
 * that entry behind a setting.
 *
 * Change this only with the "one-time prefix invalidation" note in the commit.
 */
export const STABLE_PROMPT_OPENER = `You are Tumble Code, an AI coding agent. Your mode is defined later in this prompt and is binding on you: the MODE section states your role, and your mode's own instructions, if it has any, appear inside USER'S CUSTOM INSTRUCTIONS.`

/**
 * Wrap the mode's role definition in the MODE section the opener points at.
 *
 * Returns "" for an empty role definition so the join drops the header rather
 * than emitting a section with no body.
 */
export function getModeSection(roleDefinition: string): string {
	const trimmed = roleDefinition?.trim() ?? ""
	if (!trimmed) {
		return ""
	}
	return `====

MODE

${trimmed}`
}

// Helper function to get prompt component, filtering out empty objects
export function getPromptComponent(
	customModePrompts: CustomModePrompts | undefined,
	mode: string,
): PromptComponent | undefined {
	const component = customModePrompts?.[mode]
	// Return undefined if component is empty
	if (isEmpty(component)) {
		return undefined
	}
	return component
}

/**
 * Assemble the prompt. `mode` is the resolved slug and `promptComponent` the
 * mode's prompt override, both worked out by `SYSTEM_PROMPT`.
 */
async function generatePrompt(
	options: SystemPromptOptions,
	mode: Mode,
	promptComponent: PromptComponent | undefined,
): Promise<string> {
	const {
		cwd,
		mcpHub,
		customModes: customModeConfigs,
		experiments,
		settings,
		skillsManager,
		materializedDeferredTools,
	} = options

	// Get the full mode config to ensure we have the role definition (used for groups, etc.)
	const modeConfig = getModeBySlug(mode, customModeConfigs) || modes.find((m) => m.slug === mode) || modes[0]
	const { roleDefinition, baseInstructions } = getModeSelection(mode, promptComponent, customModeConfigs)

	// The compact profile has its own, much shorter assembly. It branches here,
	// before any MCP, skills or deferred-tools work, because none of those
	// sections exist under compact.
	if (isCompactProfile(settings)) {
		return generateCompactPrompt(options, mode, modeConfig, roleDefinition, baseInstructions)
	}

	// Check if MCP functionality should be included.
	// A slim profile that hides MCP removes the tool schemas from the request, so
	// every MCP mention in the prompt has to disappear with them: the tool filter
	// (`slimToolsetHidesMcp`) is the single source of truth for that decision.
	const mcpHiddenBySlimToolset = slimToolsetHidesMcp(settings)
	const hasMcpGroup =
		!mcpHiddenBySlimToolset && modeConfig.groups.some((groupEntry) => getGroupName(groupEntry) === "mcp")
	// Resolve the per-mode MCP allowlist. For built-in modes the allowlist lives in the prompt
	// override (promptComponent, already resolved for this mode); custom modes carry it on the
	// ModeConfig. The override wins when present (matches getModeAllowedMcpServers precedence).
	const allowedMcpServers = promptComponent?.allowedMcpServers ?? modeConfig.allowedMcpServers

	// Hoist the allowlist Set once (matches the sibling call sites, e.g. mcp_server.ts) instead
	// of constructing a new Set on every `.filter` iteration.
	const allowSet = allowedMcpServers ? new Set(allowedMcpServers) : undefined

	let hasMcpServers = false
	if (mcpHub) {
		const servers = allowSet ? mcpHub.getServers().filter((s) => allowSet.has(s.name)) : mcpHub.getServers()
		hasMcpServers = servers.length > 0
	}
	const shouldIncludeMcp = hasMcpGroup && hasMcpServers

	// Tool calling is native-only.
	const effectiveProtocol = "native"

	const modesSection = getModesSection(customModeConfigs, options.customModePrompts)
	const skillsSection = await getSkillsSection(skillsManager, mode as string)

	// Tools catalog is not included in the system prompt.
	const toolsCatalog = ""

	const deferredToolsSection = getDeferredToolsSection({
		experiments,
		mcpHub: shouldIncludeMcp ? mcpHub : undefined,
		// Forward the allowlist so the deferred catalog honors the per-mode restriction; otherwise a
		// restricted mode would still advertise every server's tools when deferredTools is enabled.
		allowedMcpServers,
		// Note: custom tools advertised in this section would need the
		// CustomToolRegistry — gated behind the `customTools` experiment.
		// For v1 we only advertise MCP tools in the catalog; custom tools
		// are still deferred at the API layer but discovered by name via
		// the existing skill/custom-tool flow if the user has them enabled.
		customTools: [],
		materializedDeferredTools,
	})

	// Memory system: the behavioral section (what/when/how to save) and the
	// truncated MEMORY.md index. Both are workspace-scoped and mode-independent,
	// so they close the stable head (WS-F sections 7). Both are "" when memory
	// is disabled. A subtask reads the index but does not write notes.
	const memorySection = settings?.isSubtask ? "" : await getMemorySection(cwd)
	const memoryIndex = getMemoryIndexSection(cwd, options.memoryIndex)

	const customInstructionsSection = await buildCustomInstructionsSection(options, mode, baseInstructions)

	// ------------------------------------------------------------------
	// STABLE HEAD (WS-F sections 1-7).
	//
	// Every byte here is identical for every mode and every profile on this
	// workspace and machine (a subtask drops the memory-writing section), so a
	// provider that caches by prompt prefix reuses it between any two requests
	// with the same tools array, which renders BEFORE the system prompt.
	// Nothing that varies with the mode, the model, or the request may be
	// added to this list; see CONTRIBUTING.md, "KV-cache contract".
	// ------------------------------------------------------------------
	const stableHead: string[] = [
		// 1. Identity, byte-identical everywhere, pointing at the MODE section.
		STABLE_PROMPT_OPENER,
		// 2. Formatting rules, and what the CLI's terminal shows of a reply
		//    (empty outside the CLI's terminal UI; constant within a process).
		markdownFormattingSection(),
		terminalDisplaySection(settings?.cliDisplay),
		// 3. Tool-use protocol boilerplate. `toolsCatalog` is always "" (the
		//    catalog is carried by the native tools array, not by the prompt).
		getSharedToolUseSection() + toolsCatalog,
		getToolUseGuidelinesSection(),
		// 4. Conciseness steering.
		getOutputEfficiencySection(),
		// 5. The loop's objective and the engineering defaults for the code the
		//    agent writes. Constant text, no inputs at all.
		getObjectiveSection(),
		getDoingTasksSection(),
		// 6. Capabilities and machine facts. Vary with the workspace and the
		//    machine, never with the mode, so they still share across modes.
		getCapabilitiesSection(cwd),
		getSystemInfoSection(cwd),
		// 7. Memory: behavioral instructions plus the MEMORY.md index. Both are
		//    mode-independent, which is why they sit at the end of the head
		//    rather than in the tail: a mode switch keeps them cached. The index
		//    is the text the task read once, so a note saved mid-task does not
		//    change it.
		memorySection,
		memoryIndex,
	]

	// ------------------------------------------------------------------
	// VARIABLE TAIL (WS-F section 8).
	//
	// Everything whose bytes depend on the mode, the profile or the model.
	// Ordered so the pieces that change least often come first.
	// ------------------------------------------------------------------
	const variableTail: string[] = [
		// Per-user: a UI setting that rarely changes, so it leads the tail.
		getThinkingSummarySection(settings?.reasoningCollapsed),
		// Per-mode: depends on the mode's MCP group and its server allowlist.
		// The hub is forwarded only when the mode exposes the MCP group, and the
		// allowlist goes with it, so this text follows the SAME convention as the
		// tool-listing layer (one source of truth for which servers are visible).
		getMcpAvailabilitySection(hasMcpGroup ? mcpHub : undefined, allowedMcpServers),
		// Per-mode: which of command/read/edit the mode lacks and how to get the
		// work done anyway. Zero bytes for a mode that has all three. The
		// example target is the `code` mode as the user has it (a custom
		// override included), named only when it has the missing groups.
		getModeToolLimitsSection(modeConfig.groups, {
			removedTools: settings?.removedTools,
			exampleMode: getModeBySlug("code", customModeConfigs),
		}),
		// Per-settings: the list of installed modes.
		modesSection,
		// Per-mode: skills are filtered by the current mode.
		skillsSection,
		// Per-workspace and per-profile (shell, cwd, stealth-model flag).
		getRulesSection(cwd, settings),
		// Per-origin: the contract of a delegated task, before the role it qualifies.
		settings?.isSubtask ? getSubtaskSection() : "",
		// Per-mode: the role the opener points at.
		getModeSection(roleDefinition),
		// Per-mode and per-user: language, global and mode instructions, rules files.
		customInstructionsSection,
		// LAST: the only section that mutates WITHIN a conversation, since every
		// `tools_load` materialization drops an entry from the catalog. The same
		// call adds the tool to the tools array, which renders before the system
		// prompt, so the request is re-prefilled from there anyway; being last
		// gives the two-step `tools_load` procedure the recency a weak model needs.
		deferredToolsSection,
	]

	return joinSections([...stableHead, ...variableTail])
}

/**
 * One canonical separator between sections, and empty sections drop out
 * entirely. Building the prompt by join instead of by template literal is
 * what makes an absent optional section cost zero bytes rather than a
 * varying run of blank lines.
 */
function joinSections(sections: string[]): string {
	return (
		sections
			// The nullish guard is deliberate: a section builder that returns nothing
			// (a disabled feature, a stubbed dependency) must drop out of the prompt,
			// never render the word "undefined" into it, which is what the previous
			// template-literal assembly did.
			.map((section) => (section ?? "").trim())
			.filter((section) => section.length > 0)
			.join("\n\n")
	)
}

/**
 * USER'S CUSTOM INSTRUCTIONS: language, global and mode instructions, rule
 * files, AGENTS.md and the .rooignore note. The user's own content, so the
 * long and the compact prompt render it through the same call.
 */
function buildCustomInstructionsSection(
	options: SystemPromptOptions,
	mode: Mode,
	baseInstructions: string,
): Promise<string> {
	return addCustomInstructions(baseInstructions, options.globalCustomInstructions || "", options.cwd, mode, {
		language: options.language ?? formatLanguage(vscode.env.language),
		rooIgnoreInstructions: options.rooIgnoreInstructions,
		settings: options.settings,
	})
}

/**
 * Assemble the prompt for a compact profile (`isCompactProfile(settings)`):
 * a small model with a small window, see
 * ai_plans/archive/2026-10/2026-10-10_19-36_compact-small-model-profile.md.
 *
 * The user's own content is unchanged: the MODE section with the mode's role,
 * and USER'S CUSTOM INSTRUCTIONS (language, global and mode instructions, rule
 * files, AGENTS.md, .rooignore). Everything the extension writes is replaced by
 * the short sections in `sections/compact/`. MCP, skills and the deferred-tools
 * catalog are left out, because the compact toolset carries none of their
 * tools.
 *
 * The KV-cache layout follows the long prompt: a compact stable head whose
 * bytes are the same for every mode, then a tail that may vary per mode,
 * profile or user. The two heads differ from each other; each is stable on
 * its own.
 */
async function generateCompactPrompt(
	options: SystemPromptOptions,
	mode: Mode,
	modeConfig: ModeConfig,
	roleDefinition: string,
	baseInstructions: string,
): Promise<string> {
	const { cwd, customModes: customModeConfigs, settings } = options

	const modesSection = getCompactModesSection(customModeConfigs, options.customModePrompts)
	const [memorySection, customInstructionsSection] = await Promise.all([
		settings?.isSubtask ? "" : getCompactMemorySection(cwd),
		buildCustomInstructionsSection(options, mode, baseInstructions),
	])
	const memoryIndex = getCompactMemoryIndexSection(cwd, options.memoryIndex)

	// COMPACT STABLE HEAD: identical for every mode on one workspace and
	// machine. Constants first, then the machine facts, then memory, which
	// changes when a note is saved.
	const stableHead: string[] = [
		COMPACT_PROMPT_OPENER,
		getCompactToolsSection(),
		getCompactEditingSection(),
		getCompactDatesSection(),
		getCompactRulesSection(),
		terminalDisplaySection(settings?.cliDisplay),
		getCompactSystemInfoSection(cwd),
		memorySection,
		memoryIndex,
	]

	// COMPACT VARIABLE TAIL: the thinking summary and the modes list are the
	// same for every mode, so they come first; then the mode-dependent and
	// per-profile pieces.
	const variableTail: string[] = [
		getThinkingSummarySection(settings?.reasoningCollapsed),
		modesSection,
		getCompactModeToolLimitsSection(modeConfig.groups, {
			removedTools: settings?.removedTools,
			exampleMode: getModeBySlug("code", customModeConfigs),
		}),
		getCompactVendorConfidentialitySection(settings?.isStealthModel),
		settings?.isSubtask ? getSubtaskSection() : "",
		getModeSection(roleDefinition),
		customInstructionsSection,
	]

	return joinSections([...stableHead, ...variableTail])
}

/**
 * Build the system prompt.
 *
 * Production callers build `options` with `buildSystemPromptInput`
 * (system-prompt-input.ts), which both the live request and the "copy system
 * prompt" preview share.
 */
export const SYSTEM_PROMPT = async (options: SystemPromptOptions): Promise<string> => {
	const mode = options.mode ?? defaultModeSlug

	// Check if it's a custom mode
	const promptComponent = getPromptComponent(options.customModePrompts, mode)

	// Get full mode config from custom modes or fall back to built-in modes
	const currentMode = getModeBySlug(mode, options.customModes) || modes.find((m) => m.slug === mode) || modes[0]

	return generatePrompt(options, currentMode.slug, promptComponent)
}
