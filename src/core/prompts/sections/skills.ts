import type { SkillsManager } from "../../../services/skills/SkillsManager"

type SkillsManagerLike = Pick<SkillsManager, "getSkillsForMode"> & Partial<Pick<SkillsManager, "whenReady">>

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;")
}

export const MAX_INLINE_SKILLS = 25

/**
 * Generate the skills section for the system prompt.
 * Only includes skills relevant to the current mode and eligible for model invocation.
 * Caps inline entries at MAX_INLINE_SKILLS (project skills prioritized over global) so
 * large skill libraries never bloat the system prompt; overflow skills remain discoverable
 * via `search_marketplace`.
 *
 * @param skillsManager - The SkillsManager instance
 * @param currentMode - The current mode slug (e.g., 'code', 'architect')
 */
export async function getSkillsSection(
	skillsManager: SkillsManagerLike | undefined,
	currentMode: string | undefined,
): Promise<string> {
	if (!skillsManager || !currentMode) return ""

	// The initial scan runs unawaited, and a one-shot CLI run builds its first
	// system prompt moments after activation, so wait for it before listing.
	// `whenReady` is optional to keep the narrow test doubles in this file's
	// callers valid.
	await skillsManager.whenReady?.()

	// Get skills filtered by current mode (with override resolution), excluding manual-only skills
	const eligibleSkills = skillsManager.getSkillsForMode(currentMode).filter((s) => !s.disableModelInvocation)
	if (eligibleSkills.length === 0) return ""

	// Byte stability (WS-F): sort deterministically by source priority (project first),
	// then name, then path. Plain code-unit comparison avoids locale variance.
	const sortedSkills = [...eligibleSkills].sort((a, b) => {
		if (a.source !== b.source) return a.source === "project" ? -1 : 1
		if (a.name !== b.name) return a.name < b.name ? -1 : 1
		if (a.path !== b.path) return a.path < b.path ? -1 : 1
		return 0
	})

	const inlinedSkills = sortedSkills.slice(0, MAX_INLINE_SKILLS)
	const omittedCount = sortedSkills.length - inlinedSkills.length

	const skillsXml = inlinedSkills
		.map((skill) => {
			const name = escapeXml(skill.name)
			const description = escapeXml(skill.description)
			const locationLine = `\n    <location>${escapeXml(skill.path)}</location>`
			return `  <skill>\n    <name>${name}</name>\n    <description>${description}</description>${locationLine}\n  </skill>`
		})
		.join("\n")

	const overflowNote =
		omittedCount > 0
			? `\n- ${omittedCount} additional installed skill(s) are omitted from this list to keep the prompt compact. Use search_marketplace to discover them and load any matching skill with the skill tool.`
			: ""

	const escapedCurrentMode = escapeXml(currentMode)
	return `====

AVAILABLE SKILLS

<available_skills>
${skillsXml}
</available_skills>

<mandatory_skill_check>
REQUIRED PRECONDITION

Before producing ANY user-facing response, you MUST perform a skill applicability check.

Step 1: Skill Evaluation
- Evaluate the user's request against ALL available skill <description> entries in <available_skills>.
- Determine whether at least one skill clearly and unambiguously applies.

Step 2: Branching Decision

<if_skill_applies>
- Select EXACTLY ONE skill.
- Prefer the most specific skill when multiple skills match.
- Use the skill tool to load the skill by name.
- Load the skill's instructions fully into context BEFORE continuing.
- Follow the skill instructions precisely.
- Do NOT respond outside the skill-defined flow.
</if_skill_applies>

<if_no_skill_applies>
- Proceed with a normal response.
- Do NOT load any SKILL.md files.
</if_no_skill_applies>

CONSTRAINTS:
- Do NOT load every skill up front.
- Load skills ONLY after a skill is selected.
- Do NOT reload a skill whose instructions already appear in this conversation.
- Do NOT skip this check.
- FAILURE to perform this check is an error.
</mandatory_skill_check>

<linked_file_handling>
- When a skill is loaded, ONLY the skill instructions are present.
- Files linked from the skill are NOT loaded automatically.
- The model MUST explicitly decide to read a linked file based on task relevance.
- Do NOT assume the contents of linked files unless they have been explicitly read.
- Prefer reading the minimum necessary linked file.
- Avoid reading multiple linked files unless required.
- Treat linked files as progressive disclosure, not mandatory context.
</linked_file_handling>

<context_notes>
- The skill list is already filtered for the current mode: "${escapedCurrentMode}".
- Mode-specific skills may come from skills-${escapedCurrentMode}/ with project-level overrides taking precedence over global skills.${overflowNote}
</context_notes>

<internal_verification>
This section is for internal control only.
Do NOT include this section in user-facing output.

After completing the evaluation, internally confirm:
<skill_check_completed>true|false</skill_check_completed>
</internal_verification>
`
}
