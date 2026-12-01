import type { ToolGroup } from "@tumble-code/types"

import { TOOL_GROUPS } from "@tumble-code/types"

export { getGroupName } from "@shared/modes"

/** The tool groups a mode can turn on or off (the always-available ones are not listed). */
export const availableGroups = (Object.keys(TOOL_GROUPS) as ToolGroup[]).filter(
	(group) => !TOOL_GROUPS[group].alwaysAvailable,
)
