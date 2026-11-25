/**
 * The texts of the TUI's /model, which picks the provider profile of the
 * current mode: the rows of the interactive list, the printed list, and the
 * line that confirms a switch. The switch itself is
 * ExtensionHost.switchProfile.
 */

import type { ExtensionState, ProviderSettingsEntry } from "@tumble-code/types"

/** The provider profiles as the extension reports them in its state. */
export type ProfilesState = Pick<ExtensionState, "listApiConfigMeta" | "currentApiConfigName" | "modeApiConfigs">

/** The profile `mode` runs, as the extension picks it: the mode's own, else the current one. */
export function profileForMode(profiles: ProfilesState, mode: string): ProviderSettingsEntry | undefined {
	const id = profiles.modeApiConfigs?.[mode]
	return profiles.listApiConfigMeta?.find((entry) =>
		id ? entry.id === id : entry.name === profiles.currentApiConfigName,
	)
}

/** One row of the interactive /model list. */
export interface ProfileRow {
	/** The profile name, which is also the row's key in the picker. */
	key: string
	/** Its provider and model. */
	details: string
	/** The profile the session runs now. */
	current: boolean
}

/** The rows of the /model list; `running` names the profile the session runs (none under an override). */
export function buildProfileRows(profiles: ProfilesState | null, running: string | undefined): ProfileRow[] {
	return (profiles?.listApiConfigMeta ?? []).map((entry) => ({
		key: entry.name,
		details: [entry.apiProvider, entry.modelId].filter(Boolean).join(" "),
		current: entry.name === running,
	}))
}

/** Whether the list offers anything besides the profile already running. */
export function hasOtherProfile(rows: ProfileRow[]): boolean {
	return rows.some((row) => !row.current)
}

/** What /model without an argument prints when there is nothing to pick from. */
export function formatProfileList({
	mode,
	rows,
	settingsPath,
}: {
	mode: string
	rows: ProfileRow[]
	settingsPath: string
}): string {
	const running = rows.find((row) => row.current)
	return [
		running
			? `${mode} mode runs profile ${running.key} (${running.details}), the only one in ${settingsPath}.`
			: `No provider profile in ${settingsPath}.`,
		"/model <name> runs another profile in this mode. Create profiles in the VS Code extension, or in the profiles section of the settings file.",
	].join("\n")
}

/** The line that confirms /model <name>. */
export function formatProfileSwitched({
	mode,
	name,
	model,
	saved,
	settingsPath,
}: {
	mode: string
	name: string
	model: string | undefined
	saved: boolean
	settingsPath: string
}): string {
	const profile = `profile ${name}${model ? ` (${model})` : ""}`
	return saved
		? `${mode} mode now runs ${profile}, saved in ${settingsPath}.`
		: `Every mode now runs ${profile} for the rest of this session: it started with provider flags or --ephemeral, so nothing is saved.`
}
