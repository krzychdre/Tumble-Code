import type { CustomModePrompts, GroupEntry, ModeConfig } from "@tumble-code/types"

import { getGroupName } from "../../../shared/modes"
import { getAllModesWithPrompts } from "../modeDetails"

/**
 * "; cannot edit files or run commands" for a mode without those groups, ""
 * otherwise. A parent picks the mode of a subtask from this list, and the
 * description of a mode does not say that a report cannot be saved from it.
 */
function getMissingAbilities(groups: readonly GroupEntry[]): string {
	const present = new Set(groups.map((group) => getGroupName(group)))
	const missing: string[] = []
	if (!present.has("edit")) missing.push("edit files")
	if (!present.has("command")) missing.push("run commands")
	return missing.length === 0 ? "" : `; cannot ${missing.join(" or ")}`
}

export function getModesSection(
	customModes: ModeConfig[] | undefined,
	customModePrompts: CustomModePrompts | undefined,
): string {
	const allModes = getAllModesWithPrompts(customModes, customModePrompts)

	const modesContent = `====

MODES

- These are the currently available modes:
${allModes
	.map((mode: ModeConfig) => {
		let description: string
		if (mode.whenToUse && mode.whenToUse.trim() !== "") {
			// Use whenToUse as the primary description, indenting subsequent lines for readability
			description = mode.whenToUse.replace(/\n/g, "\n    ")
		} else {
			// Fallback to the first sentence of roleDefinition if whenToUse is not available
			description = mode.roleDefinition.split(".")[0]
		}
		return `  * "${mode.name}" mode (${mode.slug}${getMissingAbilities(mode.groups)}) - ${description}`
	})
	.join("\n")}`

	return modesContent
}
