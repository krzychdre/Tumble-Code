/**
 * MultilineTextInput Component
 *
 * A multi-line text input for Ink CLI applications.
 * Based on ink-multiline-input but simplified for our needs.
 *
 * Key behaviors:
 * - Option+Enter (macOS) / Alt+Enter: Add new line (works reliably)
 * - Shift+Enter: Add new line (requires terminal support for kitty keyboard protocol)
 * - Enter: Submit
 * - Backspace at start of line: Merge with previous line
 * - Escape: Clear all lines
 * - Arrow keys: Navigate within and between lines
 */

import { useState, useEffect, useMemo, useCallback, useRef } from "react"
import { Box, Text, useInput, type Key } from "ink"

import { isGlobalInputSequence } from "@/lib/utils/input.js"

import { isReverseSearchKey } from "./autocomplete/ReverseSearchPrompt.js"

export interface MultilineTextInputProps {
	/**
	 * Current value (can contain newlines)
	 */
	value: string
	/**
	 * Called when the value changes
	 */
	onChange: (value: string) => void
	/**
	 * Called when user submits (Enter)
	 */
	onSubmit?: (value: string) => void
	/**
	 * Called when user presses Escape
	 */
	onEscape?: () => void
	/**
	 * Called when up arrow is pressed while cursor is on the first line
	 * Use this to trigger history navigation
	 */
	onUpAtFirstLine?: () => void
	/**
	 * Called when down arrow is pressed while cursor is on the last line
	 * Use this to trigger history navigation
	 */
	onDownAtLastLine?: () => void
	/**
	 * Whether Up/Down move the cursor between lines (and reach the
	 * onUpAtFirstLine / onDownAtLastLine callbacks). Pass false while an
	 * autocomplete picker is open: those keys move its highlight instead.
	 */
	lineNavigationActive?: boolean
	/**
	 * Called on Ctrl+R (reverse search over the input history). Without it
	 * Ctrl+R does nothing; it never types a literal "r".
	 */
	onReverseSearch?: () => void
	/**
	 * Placeholder text when empty
	 */
	placeholder?: string
	/**
	 * Whether the input is active/focused
	 */
	isActive?: boolean
	/**
	 * Prompt character for the first line
	 */
	prompt?: string
	/**
	 * Terminal width in columns - used for proper line wrapping
	 * If not provided, lines won't be wrapped
	 */
	columns?: number
}

/**
 * Index of the start of the logical line containing cursorIndex.
 */
function lineStartIndex(value: string, cursorIndex: number): number {
	if (cursorIndex <= 0) {
		return 0
	}
	const prevNewline = value.lastIndexOf("\n", cursorIndex - 1)
	return prevNewline === -1 ? 0 : prevNewline + 1
}

function prevCodePointIndex(value: string, cursorIndex: number): number {
	if (cursorIndex <= 0) {
		return 0
	}
	const code = value.charCodeAt(cursorIndex - 1)
	if (code >= 0xdc00 && code <= 0xdfff && cursorIndex >= 2) {
		const prev = value.charCodeAt(cursorIndex - 2)
		if (prev >= 0xd800 && prev <= 0xdbff) {
			return cursorIndex - 2
		}
	}
	return cursorIndex - 1
}

function nextCodePointIndex(value: string, cursorIndex: number): number {
	if (cursorIndex >= value.length) {
		return value.length
	}
	const code = value.charCodeAt(cursorIndex)
	if (code >= 0xd800 && code <= 0xdbff && cursorIndex + 1 < value.length) {
		const next = value.charCodeAt(cursorIndex + 1)
		if (next >= 0xdc00 && next <= 0xdfff) {
			return cursorIndex + 2
		}
	}
	return cursorIndex + 1
}

/**
 * Index of the end of the logical line containing cursorIndex.
 */
function lineEndIndex(value: string, cursorIndex: number): number {
	const nextNewline = value.indexOf("\n", cursorIndex)
	return nextNewline === -1 ? value.length : nextNewline
}

/**
 * Index of the start of the previous word (Readline backward-word / Ctrl+W).
 */
function wordLeftIndex(value: string, cursorIndex: number): number {
	let i = cursorIndex
	while (i > 0 && /\s/.test(value[i - 1]!)) {
		i--
	}
	while (i > 0 && !/\s/.test(value[i - 1]!)) {
		i--
	}
	return i
}

/**
 * Index of the end of the next word (Readline forward-word).
 */
function wordRightIndex(value: string, cursorIndex: number): number {
	let i = cursorIndex
	while (i < value.length && /\s/.test(value[i]!)) {
		i++
	}
	while (i < value.length && !/\s/.test(value[i]!)) {
		i++
	}
	return i
}

// eslint-disable-next-line no-control-regex
const SHIFT_ENTER_CSI_U_RE = /^\x1b\[13;2(?:[:;]\d+)*u$/

/**
 * Normalize line endings to LF (\n)
 */
function normalizeLineEndings(text: string): string {
	if (text == null) return ""
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
}

/**
 * Calculate line and column position from cursor index
 */
function getCursorPosition(value: string, cursorIndex: number): { line: number; col: number } {
	const lines = value.split("\n")
	let pos = 0
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!
		const lineEnd = pos + line.length
		if (cursorIndex <= lineEnd) {
			return { line: i, col: cursorIndex - pos }
		}
		pos = lineEnd + 1 // +1 for newline
	}
	// Cursor at very end
	return { line: lines.length - 1, col: (lines[lines.length - 1] || "").length }
}

/**
 * Calculate cursor index from line and column position
 */
function getIndexFromPosition(value: string, line: number, col: number): number {
	const lines = value.split("\n")
	let index = 0
	for (let i = 0; i < line && i < lines.length; i++) {
		index += lines[i]!.length + 1 // +1 for newline
	}
	const targetLine = lines[line] || ""
	index += Math.min(col, targetLine.length)
	return index
}

/**
 * Represents a visual row after wrapping a logical line
 */
interface VisualRow {
	text: string
	logicalLineIndex: number
	isFirstRowOfLine: boolean
	startCol: number // column offset in the logical line
}

/**
 * Wrap a logical line into visual rows based on available width.
 * Uses word-boundary wrapping: prefers to break at spaces rather than
 * in the middle of words.
 */
function wrapLine(lineText: string, logicalLineIndex: number, availableWidth: number): VisualRow[] {
	if (availableWidth <= 0 || lineText.length < availableWidth) {
		return [
			{
				text: lineText,
				logicalLineIndex,
				isFirstRowOfLine: true,
				startCol: 0,
			},
		]
	}

	const rows: VisualRow[] = []
	let remaining = lineText
	let startCol = 0
	let isFirst = true

	while (remaining.length > 0) {
		if (remaining.length < availableWidth) {
			// Remaining text fits in one row
			rows.push({
				text: remaining,
				logicalLineIndex,
				isFirstRowOfLine: isFirst,
				startCol,
			})
			break
		}

		// Find a good break point - prefer breaking at a space
		let breakPoint = availableWidth

		// Look backwards from availableWidth for a space
		const searchStart = Math.min(availableWidth, remaining.length)
		let spaceIndex = -1
		for (let i = searchStart - 1; i >= 0; i--) {
			if (remaining[i] === " ") {
				spaceIndex = i
				break
			}
		}

		if (spaceIndex > 0) {
			// Found a space - break after it (include the space in this row)
			breakPoint = spaceIndex + 1
		}
		// else: no space found, break at availableWidth (mid-word break as fallback)

		const chunk = remaining.slice(0, breakPoint)
		rows.push({
			text: chunk,
			logicalLineIndex,
			isFirstRowOfLine: isFirst,
			startCol,
		})

		remaining = remaining.slice(breakPoint)
		startCol += breakPoint
		isFirst = false
	}

	return rows
}

export function MultilineTextInput({
	value,
	onChange,
	onSubmit,
	onEscape,
	onUpAtFirstLine,
	onDownAtLastLine,
	onReverseSearch,
	lineNavigationActive = true,
	placeholder = "",
	isActive = true,
	prompt = "> ",
	columns,
}: MultilineTextInputProps) {
	const [cursorIndex, setCursorIndex] = useState(value.length)

	// Use refs to track the latest values for use in the useInput callback.
	// This prevents stale closure issues when multiple keystrokes arrive
	// faster than React can re-render.
	const valueRef = useRef(value)
	const cursorIndexRef = useRef(cursorIndex)

	// Track the previous value prop to detect actual changes from the parent
	const prevValuePropRef = useRef(value)

	// Only sync valueRef when the value prop actually changes from the parent.
	// This prevents overwriting our optimistic updates during re-renders
	// triggered by internal state changes (like setCursorIndex) before the
	// parent has processed our onChange call.
	if (value !== prevValuePropRef.current) {
		valueRef.current = value
		prevValuePropRef.current = value
	}
	// cursorIndex is internal state, safe to sync on every render
	cursorIndexRef.current = cursorIndex

	// Clamp cursor if value changes externally. Compare against valueRef (which
	// holds optimistic edits before the parent re-renders) rather than the
	// possibly stale value prop, so rapid edits past the previous length never
	// snap the cursor backwards.
	useEffect(() => {
		if (cursorIndex > valueRef.current.length) {
			setCursorIndex(valueRef.current.length)
		}
	}, [value, cursorIndex])

	// Refs first, so the next keystroke sees the new state before React re-renders.
	const moveCursor = (newCursorIndex: number) => {
		cursorIndexRef.current = newCursorIndex
		setCursorIndex(newCursorIndex)
	}

	const applyEdit = (newValue: string, newCursorIndex: number) => {
		valueRef.current = newValue
		cursorIndexRef.current = newCursorIndex
		onChange(newValue)
		setCursorIndex(newCursorIndex)
	}

	// Up (-1) or down (+1) one line, keeping the column where the line is long
	// enough; past the first or last line it hands over to history navigation.
	const moveLine = (delta: -1 | 1) => {
		const currentValue = valueRef.current
		const lineCount = currentValue.split("\n").length
		const { line, col } = getCursorPosition(currentValue, cursorIndexRef.current)
		const targetLine = line + delta

		if (targetLine < 0) {
			onUpAtFirstLine?.()
		} else if (targetLine >= lineCount) {
			onDownAtLastLine?.()
		} else {
			moveCursor(getIndexFromPosition(currentValue, targetLine, col))
		}
	}

	// Handle keyboard input
	useInput(
		(input: string, key: Key) => {
			// Read from refs to get the latest values, not stale closure captures
			const currentValue = valueRef.current
			const currentCursorIndex = cursorIndexRef.current

			// Escape: clear all
			if (key.escape) {
				onEscape?.()
				return
			}

			// Ignore inputs that are handled at the App level (global shortcuts)
			// This includes Ctrl+C (exit), Shift+Tab (mode cycling), etc.
			if (isGlobalInputSequence(input, key)) {
				return
			}

			if (isReverseSearchKey(input, key)) {
				onReverseSearch?.()
				return
			}

			// Option+Enter (macOS) / Alt+Enter / Shift+Enter: add new line
			// When Option/Alt is held, the terminal sends \r but key.return is false.
			// This allows us to distinguish it from a regular Enter.
			// Also support various terminal encodings for Shift+Enter.
			const isModifiedEnter =
				(input === "\r" && !key.return) || // Option+Enter on macOS sends \r but key.return=false
				(key.return && key.shift) || // Shift+Enter if terminal reports modifiers
				input === "\x1b[27;2;13~" || // xterm modifyOtherKeys encoding for Shift+Enter
				input === "\x1b\r" || // Some terminals send ESC+CR for Shift+Enter
				input === "\x1bOM" || // Some terminals
				SHIFT_ENTER_CSI_U_RE.test(input) // CSI u encoding for Shift+Enter

			if (isModifiedEnter) {
				applyEdit(
					currentValue.slice(0, currentCursorIndex) + "\n" + currentValue.slice(currentCursorIndex),
					currentCursorIndex + 1,
				)
				return
			}

			// Enter: submit
			if (key.return) {
				onSubmit?.(currentValue)
				return
			}

			// Tab: when a picker is open, the PickerSelect rendered next to this
			// input accepts the highlighted item on Tab. With no picker there is
			// nothing to complete, so swallow it instead of inserting a literal tab.
			if (key.tab) {
				return
			}

			// Standard Readline / Emacs editing shortcuts
			if (key.home || (key.ctrl && input === "a")) {
				moveCursor(lineStartIndex(currentValue, currentCursorIndex))
				return
			}

			if (key.end || (key.ctrl && input === "e")) {
				moveCursor(lineEndIndex(currentValue, currentCursorIndex))
				return
			}

			if (key.ctrl && input === "u") {
				const start = lineStartIndex(currentValue, currentCursorIndex)
				if (start < currentCursorIndex) {
					applyEdit(currentValue.slice(0, start) + currentValue.slice(currentCursorIndex), start)
				}
				return
			}

			if (key.ctrl && input === "k") {
				const end = lineEndIndex(currentValue, currentCursorIndex)
				if (end > currentCursorIndex) {
					applyEdit(currentValue.slice(0, currentCursorIndex) + currentValue.slice(end), currentCursorIndex)
				}
				return
			}

			if ((key.ctrl && input === "w") || (key.meta && (key.backspace || key.delete))) {
				const wordStart = wordLeftIndex(currentValue, currentCursorIndex)
				if (wordStart < currentCursorIndex) {
					applyEdit(currentValue.slice(0, wordStart) + currentValue.slice(currentCursorIndex), wordStart)
				}
				return
			}

			// Arrow up/down: move between lines, or trigger history on the first/last line
			if (key.upArrow || key.downArrow) {
				if (lineNavigationActive) {
					moveLine(key.upArrow ? -1 : 1)
				}
				return
			}

			if (key.leftArrow) {
				moveCursor(
					key.meta || key.ctrl
						? wordLeftIndex(currentValue, currentCursorIndex)
						: prevCodePointIndex(currentValue, currentCursorIndex),
				)
				return
			}

			if (key.rightArrow) {
				moveCursor(
					key.meta || key.ctrl
						? wordRightIndex(currentValue, currentCursorIndex)
						: nextCodePointIndex(currentValue, currentCursorIndex),
				)
				return
			}

			// Backspace/Delete
			if (key.backspace || key.delete) {
				if (currentCursorIndex > 0) {
					const prevIndex = prevCodePointIndex(currentValue, currentCursorIndex)
					applyEdit(currentValue.slice(0, prevIndex) + currentValue.slice(currentCursorIndex), prevIndex)
				}
				return
			}

			// Never insert literal characters for unhandled Ctrl/Alt combos.
			// AltGr-composed characters (Polish "ł" etc.) reach us as an ESC
			// prefix plus the character, which ink reports as meta + a
			// printable non-ASCII character; those are text, not shortcuts.
			if (key.ctrl || (key.meta && !/^[^\p{ASCII}\p{C}]+$/u.test(input))) {
				return
			}

			// Normal character input
			if (input) {
				const normalized = normalizeLineEndings(input)
				applyEdit(
					currentValue.slice(0, currentCursorIndex) + normalized + currentValue.slice(currentCursorIndex),
					currentCursorIndex + normalized.length,
				)
			}
		},
		{ isActive },
	)

	// Split value into lines for rendering
	const lines = useMemo(() => {
		if (!value && !isActive) {
			return [placeholder]
		}
		if (!value) {
			return [""]
		}
		return value.split("\n")
	}, [value, placeholder, isActive])

	// Determine which line and column the cursor is on
	const cursorPosition = useMemo(() => {
		if (!isActive) return null
		return getCursorPosition(value, cursorIndex)
	}, [value, cursorIndex, isActive])

	// Calculate visual rows with wrapping
	const visualRows = useMemo(() => {
		const rows: VisualRow[] = []
		const promptLen = prompt.length

		for (let i = 0; i < lines.length; i++) {
			const lineText = lines[i]!
			// All rows use the same prefix width (prompt length) for consistent alignment
			const prefixLen = promptLen
			// Calculate available width for text (terminal width minus prefix)
			// Use a large number if columns is not provided
			const availableWidth = columns ? Math.max(1, columns - prefixLen) : 10000

			const lineRows = wrapLine(lineText, i, availableWidth)
			rows.push(...lineRows)
		}

		return rows
	}, [lines, columns, prompt.length])

	// Render a visual row with optional cursor
	// Uses a two-column flex layout to ensure all text is vertically aligned:
	// - Column 1: Fixed width for the prompt (only shown on first row)
	// - Column 2: Text content
	const renderVisualRow = useCallback(
		(row: VisualRow, rowIndex: number) => {
			const isPlaceholder = !value && !isActive && row.logicalLineIndex === 0
			const promptWidth = prompt.length
			// Only show the prompt on the very first visual row (first row of first line)
			const showPrompt = row.logicalLineIndex === 0 && row.isFirstRowOfLine

			// Check if cursor is on this visual row
			let hasCursor = false
			let cursorColInRow = -1

			if (cursorPosition && cursorPosition.line === row.logicalLineIndex && isActive) {
				const cursorCol = cursorPosition.col
				// Check if cursor falls within this visual row's range
				if (cursorCol >= row.startCol && cursorCol < row.startCol + row.text.length) {
					hasCursor = true
					cursorColInRow = cursorCol - row.startCol
				}
				// Cursor at the end of this row (for the last row of a line)
				else if (cursorCol === row.startCol + row.text.length) {
					// Check if this is the last visual row for this logical line
					const nextRow = visualRows[rowIndex + 1]
					if (!nextRow || nextRow.logicalLineIndex !== row.logicalLineIndex) {
						hasCursor = true
						cursorColInRow = row.text.length
					}
				}
			}

			if (hasCursor) {
				const beforeCursor = row.text.slice(0, cursorColInRow)
				const cursorAtEnd = cursorColInRow >= row.text.length
				const cursorChar = cursorAtEnd ? " " : row.text[cursorColInRow]!
				const afterCursor = cursorAtEnd ? "" : row.text.slice(cursorColInRow + 1)

				// Check if adding cursor space at end would overflow the line width.
				// When cursor is at the end of a max-width row, rendering an extra space
				// would push the content beyond the terminal width, causing visual shift.
				const wouldOverflow =
					columns !== undefined && cursorAtEnd && promptWidth + row.text.length + 1 > columns

				if (wouldOverflow) {
					// Don't add extra space - cursor will appear at start of next row when text wraps
					return (
						<Box key={rowIndex} flexDirection="row">
							<Box width={promptWidth}>{showPrompt && <Text>{prompt}</Text>}</Box>
							<Text>{row.text}</Text>
						</Box>
					)
				}

				return (
					<Box key={rowIndex} flexDirection="row">
						<Box width={promptWidth}>{showPrompt && <Text>{prompt}</Text>}</Box>
						<Text>{beforeCursor}</Text>
						<Text inverse>{cursorChar}</Text>
						<Text>{afterCursor}</Text>
					</Box>
				)
			}

			// For rows without cursor, use a space for empty text to ensure the row has height
			// This fixes the issue where empty newlines don't expand the component height
			const displayText = row.text.length === 0 ? " " : row.text

			return (
				<Box key={rowIndex} flexDirection="row">
					<Box width={promptWidth}>{showPrompt && <Text>{prompt}</Text>}</Box>
					<Text dimColor={isPlaceholder}>{displayText}</Text>
				</Box>
			)
		},
		[prompt, cursorPosition, value, isActive, visualRows, columns],
	)

	return <Box flexDirection="column">{visualRows.map((row, index) => renderVisualRow(row, index))}</Box>
}
