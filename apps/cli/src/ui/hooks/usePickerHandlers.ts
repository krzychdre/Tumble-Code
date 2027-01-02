import { useCallback } from "react"
import type { WebviewMessage } from "@tumble-code/types"

import type {
	AutocompletePickerState,
	AutocompleteInputHandle,
	ModeResult,
	HistoryResult,
} from "../components/autocomplete/index.js"
import { useCLIStore } from "../store.js"
import { useUIStateStore } from "../stores/uiStateStore.js"
import { resetInlineImages } from "../graphics/inlineImages.js"
import { modeSwitchNotice } from "../utils/modeSwitchNotice.js"

export interface UsePickerHandlersOptions {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	autocompleteRef: React.RefObject<AutocompleteInputHandle<any> | null>
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	followupAutocompleteRef: React.RefObject<AutocompleteInputHandle<any> | null>
	sendToExtension: ((msg: WebviewMessage) => void) | null
	showInfo: (msg: string, duration?: number) => void
	/** The model a mode's profile runs, named in the mode-switch toast; undefined under an override. */
	getModelForMode?: (mode: string) => string | undefined
	/** Forget the transcript bookkeeping of the current task (the client's transcript reader). */
	resetTranscript: () => void
}

export interface UsePickerHandlersReturn {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	handlePickerStateChange: (state: AutocompletePickerState<any>) => void
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	handlePickerSelect: (item: any) => void
	handlePickerClose: () => void
	handlePickerIndexChange: (index: number) => void
}

/**
 * Hook to handle autocomplete picker interactions.
 *
 * Responsibilities:
 * - Handle picker state changes from AutocompleteInput
 * - Handle item selection (special handling for modes and history items)
 * - Handle mode switching via picker
 * - Handle task switching via history picker
 * - Handle picker close and index change
 */
export function usePickerHandlers({
	autocompleteRef,
	followupAutocompleteRef,
	sendToExtension,
	showInfo,
	getModelForMode,
	resetTranscript,
}: UsePickerHandlersOptions): UsePickerHandlersReturn {
	const { isLoading, currentTaskId, setCurrentTaskId } = useCLIStore()
	const { pickerState, setPickerState } = useUIStateStore()

	const closeBothPickers = useCallback(() => {
		autocompleteRef.current?.closePicker()
		followupAutocompleteRef.current?.closePicker()
	}, [autocompleteRef, followupAutocompleteRef])

	/**
	 * Handle picker state changes from AutocompleteInput
	 */
	const handlePickerStateChange = useCallback(
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(state: AutocompletePickerState<any>) => {
			setPickerState(state)
		},
		[setPickerState],
	)

	/**
	 * Handle item selection from external PickerSelect
	 */
	const handlePickerSelect = useCallback(
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(item: any) => {
			// Check if this is a mode selection.
			if (pickerState.activeTrigger?.id === "mode" && item && typeof item === "object" && "slug" in item) {
				const modeItem = item as ModeResult

				if (sendToExtension) {
					sendToExtension({ type: "mode", text: modeItem.slug })
					showInfo(modeSwitchNotice(modeItem.name, getModelForMode?.(modeItem.slug)), 2000)
				}

				closeBothPickers()
			}
			// Check if this is a history item selection.
			else if (pickerState.activeTrigger?.id === "history" && item && typeof item === "object" && "id" in item) {
				const historyItem = item as HistoryResult

				// Don't allow task switching while a task is in progress (loading).
				if (isLoading) {
					showInfo("Cannot switch tasks while task is in progress", 2000)
					closeBothPickers()
					return
				}

				// If selecting the same task that's already loaded, just close the picker.
				if (historyItem.id === currentTaskId) {
					closeBothPickers()
					return
				}

				// Send showTaskWithId message to extension to resume the task
				if (sendToExtension) {
					// Use selective reset that preserves global state (taskHistory, modes, commands)
					useCLIStore.getState().resetForTaskSwitch()
					// Set the resuming flag so message handlers know we're resuming
					// This prevents skipping the first text message (which is historical)
					useCLIStore.getState().setIsResumingTask(true)
					// Track which task we're switching to
					setCurrentTaskId(historyItem.id)
					// Forget the old task's bookkeeping and cached inline images across the switch
					resetInlineImages()
					resetTranscript()

					// Send message to resume the selected task
					// This triggers createTaskWithHistoryItem -> postStateToWebview
					// which includes clineMessages and handles mode restoration
					sendToExtension({ type: "showTaskWithId", text: historyItem.id })
				}

				// Close the picker
				closeBothPickers()
			} else {
				// Handle other item selections normally
				autocompleteRef.current?.handleItemSelect(item)
				followupAutocompleteRef.current?.handleItemSelect(item)
			}
		},
		[
			pickerState.activeTrigger,
			isLoading,
			showInfo,
			getModelForMode,
			currentTaskId,
			setCurrentTaskId,
			sendToExtension,
			closeBothPickers,
			autocompleteRef,
			followupAutocompleteRef,
			resetTranscript,
		],
	)

	/**
	 * Handle picker close from external PickerSelect
	 */
	const handlePickerClose = closeBothPickers

	/**
	 * Handle picker index change from external PickerSelect
	 */
	const handlePickerIndexChange = useCallback(
		(index: number) => {
			autocompleteRef.current?.handleIndexChange(index)
			followupAutocompleteRef.current?.handleIndexChange(index)
		},
		[autocompleteRef, followupAutocompleteRef],
	)

	return {
		handlePickerStateChange,
		handlePickerSelect,
		handlePickerClose,
		handlePickerIndexChange,
	}
}
