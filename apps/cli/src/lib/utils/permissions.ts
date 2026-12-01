import type { TumbleCodeSettings } from "@tumble-code/types"

export type PermissionMode = "ask" | "allow"

type AllowPermissionSettings = Pick<TumbleCodeSettings, "autoApprovalEnabled" | "autoApprovalMode">

export type CliPermissionSettings = Partial<AllowPermissionSettings> & Pick<TumbleCodeSettings, "autoApprovalEnabled">

export const PERMISSIONS_COMMAND_USAGE = [
	"Usage: /permissions <mode>",
	"",
	"Modes:",
	"  ask    Ask before actions",
	"  allow  Allow actions without approval",
].join("\n")

const ASK_PERMISSION_SETTINGS: CliPermissionSettings = {
	autoApprovalEnabled: false,
}

const ALLOW_PERMISSION_SETTINGS: CliPermissionSettings = {
	autoApprovalEnabled: true,
	// Bypass approves every action before any toggle is read, which is what
	// "allow" means for a session nobody is watching. It still asks followup
	// questions and keeps the plan-approval gate.
	autoApprovalMode: "bypass",
}

export type PermissionArgumentResult =
	{ success: true; mode: PermissionMode } | { success: true; help: string } | { success: false; error: string }

export function getPermissionMode(nonInteractive: boolean): PermissionMode {
	return nonInteractive ? "allow" : "ask"
}

const PERMISSION_MODE_EFFECTS: Record<PermissionMode, string> = {
	allow: "actions run without approval",
	ask: "actions wait for approval",
}

/** The line a print run starts with on stderr, e.g. `[permissions] allow: actions run without approval`. */
export function describePermissionMode(mode: PermissionMode): string {
	return `[permissions] ${mode}: ${PERMISSION_MODE_EFFECTS[mode]}`
}

export function getPermissionSettings(mode: PermissionMode): CliPermissionSettings {
	return { ...(mode === "allow" ? ALLOW_PERMISSION_SETTINGS : ASK_PERMISSION_SETTINGS) }
}

export function getPermissionsCommandHelp(currentMode: PermissionMode): string {
	return `Current permissions mode: ${currentMode}\n\n${PERMISSIONS_COMMAND_USAGE}`
}

export function resolvePermissionArgument(argument: string, currentMode: PermissionMode): PermissionArgumentResult {
	const tokens = argument.trim().toLowerCase().split(/\s+/).filter(Boolean)

	if (tokens.length === 0) {
		return { success: true, help: getPermissionsCommandHelp(currentMode) }
	}

	if (tokens.length === 1 && (tokens[0] === "ask" || tokens[0] === "allow")) {
		return { success: true, mode: tokens[0] }
	}

	return { success: false, error: PERMISSIONS_COMMAND_USAGE }
}
