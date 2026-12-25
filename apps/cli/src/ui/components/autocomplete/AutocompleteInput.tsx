import { useState, useCallback, useEffect, useImperativeHandle, forwardRef, useRef, type Ref } from "react"

import { useInputHistory } from "../../hooks/useInputHistory.js"
import { useTerminalSize } from "../../hooks/TerminalSizeContext.js"
import { useUIStateStore } from "../../stores/uiStateStore.js"
import { MultilineTextInput } from "../MultilineTextInput.js"
import { acceptQuery, searchOlder, startReverseSearch, type ReverseSearchState } from "../../utils/reverseSearch.js"
import { ReverseSearchPrompt } from "./ReverseSearchPrompt.js"

import type { AutocompleteItem, AutocompleteTrigger, AutocompletePickerState } from "./types.js"
import { useAutocompletePicker } from "./useAutocompletePicker.js"

export interface AutocompleteInputProps<T extends AutocompleteItem = AutocompleteItem> {
	/** Placeholder text when input is empty */
	placeholder?: string
	/** Called when user submits text (Enter without picker open) */
	onSubmit: (value: string) => void
	/** Whether the input is active/focused */
	isActive?: boolean
	/** Array of autocomplete triggers to enable */
	triggers: AutocompleteTrigger<T>[]
	/** Called when an item is selected from the picker */
	onSelect?: (item: T) => void
	/** Called when picker state changes - use this to render PickerSelect externally */
	onPickerStateChange?: (state: AutocompletePickerState<T>) => void
	/** Prompt character for the first line (default: "" — InputArea renders the ❯) */
	prompt?: string
}

/**
 * Ref handle for AutocompleteInput - allows parent to access picker state and actions
 */
export interface AutocompleteInputHandle<T extends AutocompleteItem = AutocompleteItem> {
	/** Current picker state */
	pickerState: AutocompletePickerState<T>
	/** Handle item selection from external picker */
	handleItemSelect: (item: T) => void
	/** Handle index change from external picker */
	handleIndexChange: (index: number) => void
	/** Close the picker */
	closePicker: () => void
	/** Force refresh search results (used when async data arrives after initial search) */
	refreshSearch: () => void
	/**
	 * Replace the prompt text as if typed, so triggers fire: `setValue("#")`
	 * opens the task history picker (/resume, --resume).
	 */
	setValue: (value: string) => void
}

/**
 * Inner component implementation
 */
function AutocompleteInputInner<T extends AutocompleteItem>(
	{
		placeholder = "Type your message...",
		onSubmit,
		isActive = true,
		triggers,
		onSelect,
		onPickerStateChange,
		prompt = "",
	}: AutocompleteInputProps<T>,
	ref: Ref<AutocompleteInputHandle<T>>,
) {
	const [inputValue, setInputValue] = useState("")

	// Counter to force re-mount of MultilineTextInput to move cursor to end
	const [inputKeyCounter, setInputKeyCounter] = useState(0)

	// Get terminal size for proper line wrapping
	const { columns } = useTerminalSize()

	// Autocomplete picker state
	const [pickerState, pickerActions] = useAutocompletePicker(triggers)

	// Input history
	const { addEntry, historyValue, isBrowsing, resetBrowsing, history, draft, setDraft, navigateUp, navigateDown } =
		useInputHistory({
			isActive: isActive && !pickerState.isOpen,
			getCurrentInput: () => inputValue,
		})

	const [wasBrowsing, setWasBrowsing] = useState(false)

	// Ctrl+R reverse search over the input history (UI plan §4). While it
	// runs, ReverseSearchPrompt replaces the text input and owns the keys.
	const [search, setSearch] = useState<ReverseSearchState | null>(null)
	const searchRef = useRef(search)
	searchRef.current = search
	const historyRef = useRef(history)
	historyRef.current = history
	const inputValueRef = useRef(inputValue)
	inputValueRef.current = inputValue
	// What was typed before Ctrl+R; Escape gives it back.
	const draftBeforeSearchRef = useRef("")

	// Track previous picker state values to avoid unnecessary parent updates
	const prevPickerStateRef = useRef({
		isOpen: pickerState.isOpen,
		resultsLength: pickerState.results.length,
		selectedIndex: pickerState.selectedIndex,
		isLoading: pickerState.isLoading,
	})

	// Notify parent of picker state changes only when relevant properties change
	// This prevents double renders from cascading state updates
	useEffect(() => {
		const prev = prevPickerStateRef.current
		const curr = {
			isOpen: pickerState.isOpen,
			resultsLength: pickerState.results.length,
			selectedIndex: pickerState.selectedIndex,
			isLoading: pickerState.isLoading,
		}

		// Only notify if something visually relevant changed
		if (
			prev.isOpen !== curr.isOpen ||
			prev.resultsLength !== curr.resultsLength ||
			prev.selectedIndex !== curr.selectedIndex ||
			prev.isLoading !== curr.isLoading
		) {
			prevPickerStateRef.current = curr
			onPickerStateChange?.(pickerState)
		}
	}, [pickerState, onPickerStateChange])

	// Keep UI state informed whether the prompt currently holds draft text so
	// 2-stage Escape clears the draft before cancelling an active task. Updating
	// in an effect ensures all useInput listeners for the same Escape keypress
	// observe the pre-clear value regardless of registration order.
	useEffect(() => {
		useUIStateStore.getState().setHasInputDraft(inputValue.length > 0)
	}, [inputValue])

	useEffect(() => {
		return () => {
			useUIStateStore.getState().setHasInputDraft(false)
		}
	}, [])

	// Handle history navigation
	useEffect(() => {
		if (isBrowsing && !wasBrowsing) {
			if (historyValue !== null) {
				setInputValue(historyValue)
				setInputKeyCounter((c) => c + 1)
			}
		} else if (!isBrowsing && wasBrowsing) {
			setInputValue(draft)
			setInputKeyCounter((c) => c + 1)
		} else if (isBrowsing && historyValue !== null && historyValue !== inputValue) {
			setInputValue(historyValue)
			setInputKeyCounter((c) => c + 1)
		}

		setWasBrowsing(isBrowsing)
	}, [isBrowsing, wasBrowsing, historyValue, draft, inputValue])

	/**
	 * Get the last line from input value
	 */
	const getLastLine = useCallback((value: string): string => {
		const lines = value.split("\n")
		return lines[lines.length - 1] || ""
	}, [])

	/**
	 * Handle input value changes
	 */
	const handleChange = useCallback(
		(value: string) => {
			// Check for trigger activation
			const lastLine = getLastLine(value)
			const result = pickerActions.handleInputChange(value, lastLine)

			// If trigger consumes its character, use the consumed value instead
			const effectiveValue = result.consumedValue ?? value

			setInputValue(effectiveValue)

			// If user types while browsing history, exit browsing mode
			// This prevents the history effect from overwriting their edits
			if (isBrowsing) {
				resetBrowsing(effectiveValue)
			} else {
				setDraft(effectiveValue)
			}
		},
		[pickerActions, isBrowsing, setDraft, getLastLine, resetBrowsing],
	)

	/**
	 * Handle item selection from picker
	 */
	const handleItemSelect = useCallback(
		(item: T) => {
			const lastLine = getLastLine(inputValue)
			const newValue = pickerActions.handleSelect(item, inputValue, lastLine)

			setInputValue(newValue)
			setDraft(newValue)
			// Increment counter to force re-mount and move cursor to end
			setInputKeyCounter((c) => c + 1)

			// Notify parent
			onSelect?.(item)
		},
		[inputValue, pickerActions, setDraft, getLastLine, onSelect],
	)

	/**
	 * Handle form submission
	 */
	const handleSubmit = useCallback(
		async (text: string) => {
			const trimmed = text.trim()

			if (!trimmed) {
				return
			}

			// Enter belongs to the picker while it is open (PickerSelect accepts
			// the highlighted item); the input keeps receiving keys meanwhile so
			// that typing filters the list, which is why this guard is needed.
			if (pickerState.isOpen) {
				return
			}

			await addEntry(trimmed)

			resetBrowsing("")
			setInputValue("")

			onSubmit(trimmed)
		},
		[pickerState.isOpen, addEntry, resetBrowsing, onSubmit],
	)

	const startSearch = useCallback(() => {
		if (pickerState.isOpen) {
			return
		}

		draftBeforeSearchRef.current = inputValueRef.current
		setSearch(startReverseSearch(historyRef.current))
	}, [pickerState.isOpen])

	const searchType = useCallback((text: string) => {
		setSearch((current) => current && acceptQuery(current, historyRef.current, current.query + text))
	}, [])

	const searchBackspace = useCallback(() => {
		setSearch((current) => current && acceptQuery(current, historyRef.current, current.query.slice(0, -1)))
	}, [])

	const searchOlderMatch = useCallback(() => {
		setSearch((current) => current && searchOlder(current, historyRef.current))
	}, [])

	/** Leave the search with `text` in the prompt, the cursor at its end. */
	const endSearch = useCallback(
		(text: string) => {
			setSearch(null)
			setInputValue(text)
			setDraft(text)
			resetBrowsing(text)
			setInputKeyCounter((c) => c + 1)
		},
		[setDraft, resetBrowsing],
	)

	const searchAccept = useCallback(() => {
		const current = searchRef.current
		const match = current?.matchIndex != null ? historyRef.current[current.matchIndex] : undefined
		endSearch(match ?? draftBeforeSearchRef.current)
	}, [endSearch])

	const searchCancel = useCallback(() => endSearch(draftBeforeSearchRef.current), [endSearch])

	/**
	 * Handle escape key
	 */
	const handleEscape = useCallback(() => {
		// If picker is open, close it without clearing text
		if (pickerState.isOpen) {
			pickerActions.handleClose()
			return
		}

		// Clear all input on Escape when picker is not open
		setInputValue("")
		setDraft("")
		resetBrowsing("")
	}, [pickerState.isOpen, pickerActions, setDraft, resetBrowsing])

	// No Enter/Tab handler here on purpose: while the picker is open those keys
	// are owned by the PickerSelect the parent renders, which calls
	// handleItemSelect through the ref. A second handler on the same key press
	// would accept the item twice.

	// Expose handle to parent via ref
	useImperativeHandle(
		ref,
		() => ({
			pickerState,
			handleItemSelect,
			handleIndexChange: pickerActions.handleIndexChange,
			closePicker: pickerActions.handleClose,
			refreshSearch: pickerActions.forceRefresh,
			setValue: (value: string) => {
				handleChange(value)
				// Re-mount so the cursor lands at the end of the new text.
				setInputKeyCounter((c) => c + 1)
			},
		}),
		[
			pickerState,
			handleItemSelect,
			pickerActions.handleIndexChange,
			pickerActions.handleClose,
			pickerActions.forceRefresh,
			handleChange,
		],
	)

	if (search && isActive) {
		return (
			<ReverseSearchPrompt
				state={search}
				match={search.matchIndex != null ? (history[search.matchIndex] ?? null) : null}
				onType={searchType}
				onBackspace={searchBackspace}
				onOlder={searchOlderMatch}
				onAccept={searchAccept}
				onCancel={searchCancel}
			/>
		)
	}

	return (
		<MultilineTextInput
			key={`autocomplete-input-${inputKeyCounter}`}
			value={inputValue}
			onChange={handleChange}
			onSubmit={handleSubmit}
			onEscape={handleEscape}
			onUpAtFirstLine={navigateUp}
			onDownAtLastLine={navigateDown}
			onReverseSearch={startSearch}
			lineNavigationActive={!pickerState.isOpen}
			placeholder={placeholder}
			isActive={isActive}
			prompt={prompt}
			columns={columns}
		/>
	)
}

/**
 * A multiline text input with autocomplete support.
 *
 * Features:
 * - Multiline text editing with history
 * - Trigger-based autocomplete (e.g., @ for files, / for commands)
 * - Keyboard navigation in picker
 * - Exposes picker state via ref for external picker rendering
 *
 * @template T - The type of autocomplete items
 *
 * @example
 * ```tsx
 * const inputRef = useRef<AutocompleteInputHandle<MyItem>>(null)
 *
 * <AutocompleteInput
 *   ref={inputRef}
 *   triggers={myTriggers}
 *   onSubmit={handleSubmit}
 *   onPickerStateChange={(state) => setPickerState(state)}
 * />
 *
 * {pickerState.isOpen && (
 *   <PickerSelect
 *     results={pickerState.results}
 *     selectedIndex={pickerState.selectedIndex}
 *     onSelect={inputRef.current?.handleItemSelect}
 *     // ...
 *   />
 * )}
 * ```
 */
export const AutocompleteInput = forwardRef(AutocompleteInputInner) as <T extends AutocompleteItem>(
	props: AutocompleteInputProps<T> & { ref?: Ref<AutocompleteInputHandle<T>> },
) => ReturnType<typeof AutocompleteInputInner>

/**
 * Re-export types for convenience
 */
export type { AutocompleteItem, AutocompleteTrigger, AutocompletePickerState } from "./types.js"
