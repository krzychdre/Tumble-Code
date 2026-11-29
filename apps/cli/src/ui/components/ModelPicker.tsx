import { memo, useCallback, useMemo, useState } from "react"
import { Box, Text } from "ink"

import { buildProfileRows, type ProfileRow, type ProfilesState } from "@/lib/utils/model-command.js"

import * as theme from "../theme.js"
import { figures } from "../figures.js"
import { PickerSelect } from "./autocomplete/index.js"

/** Profile rows shown at once; the list lives in the height-clamped tail. */
const MAX_VISIBLE_PROFILES = 8

export interface ModelPickerProps {
	/** The mode whose profile the list changes. */
	mode: string
	/** The profiles as the extension reports them. */
	profiles: ProfilesState | null
	/** The profile the session runs now, marked in the list; undefined under an override. */
	runningProfile: string | undefined
	/** Enter: the name of the highlighted profile. */
	onSelect: (name: string) => void
	/** Esc: close without a change. */
	onClose: () => void
	/** When false, the list ignores all input (default true) */
	isActive?: boolean
}

function renderRow(row: ProfileRow, isSelected: boolean) {
	return (
		<Text wrap="truncate-end">
			<Text color={theme.success}>{row.current ? figures.bullet : " "} </Text>
			<Text bold={isSelected}>{row.key}</Text>
			{row.details && <Text color={theme.secondaryText}> ({row.details})</Text>}
		</Text>
	)
}

/**
 * `/model` without an argument: the provider profiles to pick from, like the
 * profile dropdown of the VS Code extension. The rows, the keys and
 * the scrolling are the autocomplete picker's (PickerSelect), so the list
 * looks and moves like the `/` and `#` pickers; the frame and the title are
 * the MCP panel's, because unlike those pickers this list is not filtered by
 * typing and has to say which mode it changes. Shift+Tab is held back by
 * useGlobalInput while it is open, so the mode cannot change under it.
 */
function ModelPicker({ mode, profiles, runningProfile, onSelect, onClose, isActive = true }: ModelPickerProps) {
	const rows = useMemo(() => buildProfileRows(profiles, runningProfile), [profiles, runningProfile])
	// Open on the profile in use, so Enter straight away changes nothing.
	const [selectedIndex, setSelectedIndex] = useState(() =>
		Math.max(
			0,
			rows.findIndex((row) => row.current),
		),
	)
	const handleSelect = useCallback((row: ProfileRow) => onSelect(row.key), [onSelect])

	return (
		<Box borderStyle="round" borderColor={theme.permission} paddingX={1} flexDirection="column">
			<Text bold color={theme.permission}>
				Provider profile for {mode} mode
			</Text>

			<PickerSelect
				results={rows}
				selectedIndex={selectedIndex}
				maxVisible={Math.min(MAX_VISIBLE_PROFILES, rows.length)}
				onSelect={handleSelect}
				onEscape={onClose}
				onIndexChange={setSelectedIndex}
				renderItem={renderRow}
				isActive={isActive}
			/>

			<Box marginTop={1}>
				<Text color={theme.secondaryText} wrap="truncate-end">
					{`${figures.arrowUp}${figures.arrowDown} select ${figures.dot} enter switch ${figures.dot} esc close`}
				</Text>
			</Box>
		</Box>
	)
}

export default memo(ModelPicker)
