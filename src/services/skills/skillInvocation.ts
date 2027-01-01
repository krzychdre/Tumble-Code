import * as path from "path"
import type { SkillContent } from "@tumble-code/types"

export interface SkillLookup {
	getSkillContent(name: string, currentMode?: string): Promise<SkillContent | null>
}

export async function resolveSkillContentForMode(
	skillsManager: SkillLookup | undefined,
	skillName: string,
	currentMode: string,
): Promise<SkillContent | null> {
	if (!skillsManager) {
		return null
	}

	return skillsManager.getSkillContent(skillName, currentMode)
}

type SkillContentForFormatting = Pick<SkillContent, "source" | "description" | "instructions"> &
	Partial<Pick<SkillContent, "path" | "pluginRoot" | "sourceUrl">>

export function buildSkillApprovalMessage(
	skillName: string,
	args: string | undefined,
	skillContent: Pick<SkillContent, "source" | "description">,
	toolCallId?: string,
): string {
	return JSON.stringify({
		tool: "skill",
		skill: skillName,
		args,
		source: skillContent.source,
		description: skillContent.description,
		// Stamp the native tool-call id so the finalized-duplicate dedup links
		// this complete card to its streaming placeholder.
		toolCallId,
	})
}

export function buildSkillResult(
	skillName: string,
	args: string | undefined,
	skillContent: SkillContentForFormatting,
): string {
	let result = `Skill: ${skillName}`

	if (skillContent.description) {
		result += `\nDescription: ${skillContent.description}`
	}

	if (args) {
		result += `\nProvided arguments: ${args}`
	}

	result += `\nSource: ${skillContent.source}`

	if (skillContent.path && (skillContent.sourceUrl || skillContent.pluginRoot)) {
		const skillDir = path.dirname(skillContent.path)
		result += `\nSkill directory: ${skillDir}`
		if (skillContent.pluginRoot && skillContent.pluginRoot !== skillDir) {
			result += `\nPlugin root: ${skillContent.pluginRoot}`
		}
		result += `\nRelative paths in the instructions (e.g. references/, scripts/, assets/) resolve from the skill directory above.`
	}

	result += `\n\n--- Skill Instructions ---\n\n${skillContent.instructions}`

	return result
}
