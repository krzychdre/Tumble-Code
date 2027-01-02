import { distance } from "fastest-levenshtein"

import { addLineNumbers } from "../../../integrations/misc/extract-text"
import { normalizeString } from "../../../utils/text-normalization"

const MAX_LISTED_LINES = 10 // Line numbers listed when a SEARCH text occurs in many places

export interface AppliedEdit {
	index: number
	lineDelta: number
}

/**
 * Shifts a 1-based line number from original file numbering by edits applied at or above it.
 * A block placed by the whole-file fallback can sit below the hints of later blocks.
 */
export function shiftLine(originalLine: number, edits: AppliedEdit[]): number {
	return edits.reduce((line, edit) => (line - 1 >= edit.index ? line + edit.lineDelta : line), originalLine)
}

export function getSimilarity(original: string, search: string): number {
	// Empty searches are no longer supported
	if (search === "") {
		return 0
	}

	// Use the normalizeString utility to handle smart quotes and other special characters
	const normalizedOriginal = normalizeString(original)
	const normalizedSearch = normalizeString(search)

	if (normalizedOriginal === normalizedSearch) {
		return 1
	}

	// Calculate Levenshtein distance using fastest-levenshtein's distance function
	const dist = distance(normalizedOriginal, normalizedSearch)

	// Calculate similarity ratio (0 to 1, where 1 is an exact match)
	const maxLength = Math.max(normalizedOriginal.length, normalizedSearch.length)
	return 1 - dist / maxLength
}

/**
 * Performs a "middle-out" search of `lines` (between [startIndex, endIndex]) to find
 * the slice that is most similar to `searchChunk`. Returns the best score, index, and matched text.
 */
export function fuzzySearch(lines: string[], searchChunk: string, startIndex: number, endIndex: number) {
	let bestScore = 0
	let bestMatchIndex = -1
	let bestMatchContent = ""
	const searchLen = searchChunk.split(/\r?\n/).length

	// Middle-out from the midpoint
	const midPoint = Math.floor((startIndex + endIndex) / 2)
	let leftIndex = midPoint
	let rightIndex = midPoint + 1

	while (leftIndex >= startIndex || rightIndex <= endIndex - searchLen) {
		if (leftIndex >= startIndex) {
			const originalChunk = lines.slice(leftIndex, leftIndex + searchLen).join("\n")
			const similarity = getSimilarity(originalChunk, searchChunk)
			if (similarity > bestScore) {
				bestScore = similarity
				bestMatchIndex = leftIndex
				bestMatchContent = originalChunk
			}
			leftIndex--
		}

		if (rightIndex <= endIndex - searchLen) {
			const originalChunk = lines.slice(rightIndex, rightIndex + searchLen).join("\n")
			const similarity = getSimilarity(originalChunk, searchChunk)
			if (similarity > bestScore) {
				bestScore = similarity
				bestMatchIndex = rightIndex
				bestMatchContent = originalChunk
			}
			rightIndex++
		}
	}

	return { bestScore, bestMatchIndex, bestMatchContent }
}

/**
 * Returns every start index in `lines` where `searchChunk` matches line-for-line after
 * `normalizeString`, preserving empty lines so `"foo\nbar\n"` cannot falsely match `"foo\n\nbar"`.
 * Used to scan the whole file when the :start_line: hint is wrong, skipping fuzzySearch's
 * Levenshtein work.
 */
export function findExactMatches(lines: string[], searchChunk: string): number[] {
	const targetLines = searchChunk.split(/\r?\n/).map((line) => normalizeString(line))
	const searchLen = targetLines.length
	const matches: number[] = []
	if (searchLen === 0 || targetLines.every((line) => line === "")) {
		return matches
	}

	const normalizedLines = lines.map((line) => normalizeString(line))
	const firstTarget = targetLines[0]
	for (let i = 0; i + searchLen <= normalizedLines.length; i++) {
		if (normalizedLines[i] !== firstTarget) {
			continue
		}
		let allMatch = true
		for (let j = 1; j < searchLen; j++) {
			if (normalizedLines[i + j] !== targetLines[j]) {
				allMatch = false
				break
			}
		}
		if (allMatch) {
			matches.push(i)
		}
	}
	return matches
}

/** Whether the characters on both sides of `offset` belong to one word. Slices of 2 hold a surrogate pair. */
function isInsideWord(text: string, offset: number): boolean {
	return (
		/[\p{L}\p{M}\p{N}_]$/u.test(text.slice(Math.max(0, offset - 2), offset)) &&
		/^[\p{L}\p{M}\p{N}_]/u.test(text.slice(offset, offset + 2))
	)
}

/** Offsets where `fragment` occurs verbatim in `text` without cutting a word at either end. */
export function findFragmentOffsets(text: string, fragment: string): number[] {
	const offsets: number[] = []
	for (let offset = text.indexOf(fragment); offset !== -1; offset = text.indexOf(fragment, offset + 1)) {
		if (!isInsideWord(text, offset) && !isInsideWord(text, offset + fragment.length)) {
			offsets.push(offset)
		}
	}
	return offsets
}

/** 1-based number of the line that holds `offset`. */
export function lineAt(text: string, offset: number): number {
	return text.slice(0, offset).split("\n").length
}

export function ambiguousFragmentError(text: string, offsets: number[]): string {
	const lines = [...new Set(offsets.map((offset) => lineAt(text, offset)))]
	const listed = lines.slice(0, MAX_LISTED_LINES).join(", ")
	const more = lines.length > MAX_LISTED_LINES ? ` and ${lines.length - MAX_LISTED_LINES} more` : ""
	return (
		`The SEARCH text is only part of a line and occurs ${offsets.length} times in the file (at lines ${listed}${more}), so it is not clear which one to change. ` +
		"Send this block again with a longer SEARCH text that occurs only once. Best: copy the whole line from the file into SEARCH and write the whole new line in REPLACE."
	)
}

const INDENT_TAB_WIDTH = 4

function indentVisualWidth(indent: string): number {
	let width = 0
	for (const ch of indent) {
		width += ch === "\t" ? INDENT_TAB_WIDTH : 1
	}
	return width
}

function dedentByWidth(indent: string, removeWidth: number): string {
	let remaining = removeWidth
	let index = indent.length
	while (index > 0 && remaining > 0) {
		const charWidth = indent[index - 1] === "\t" ? INDENT_TAB_WIDTH : 1
		if (charWidth > remaining) {
			break
		}
		remaining -= charWidth
		index--
	}
	return indent.slice(0, index)
}

function formatIndentDelta(matchedIndent: string, deltaWidth: number): string {
	if (deltaWidth === 0) {
		return matchedIndent
	}
	if (deltaWidth < 0) {
		return dedentByWidth(matchedIndent, -deltaWidth)
	}
	if (matchedIndent.includes("\t") && !matchedIndent.includes(" ") && deltaWidth % INDENT_TAB_WIDTH === 0) {
		return matchedIndent + "\t".repeat(deltaWidth / INDENT_TAB_WIDTH)
	}
	return matchedIndent + " ".repeat(deltaWidth)
}

/**
 * Reindents replacement lines relative to the indentation delta between the first matched line
 * and the first search line, preserving blank lines, intentional trailing whitespace, and
 * handling tab vs space indentation safely.
 */
export function reindentReplacement(matchedLines: string[], searchLines: string[], replaceLines: string[]): string[] {
	const matchedIndent = matchedLines[0]?.match(/^[\t ]*/)?.[0] ?? ""
	const searchBaseIndent = searchLines[0]?.match(/^[\t ]*/)?.[0] ?? ""
	const matchedUsesTabsOnly = matchedIndent.includes("\t") && !matchedIndent.includes(" ")
	const matchedUsesSpacesOnly = matchedIndent.includes(" ") && !matchedIndent.includes("\t")

	return replaceLines.map((line) => {
		// Preserve blank lines without filling them with indentation whitespace.
		if (line.length === 0 || line.trim().length === 0) {
			return ""
		}

		// Preserve intentional trailing whitespace by slicing off only the leading indent.
		const currentIndent = line.match(/^[\t ]*/)?.[0] ?? ""
		const body = line.slice(currentIndent.length)

		if (matchedIndent === searchBaseIndent) {
			return line
		}

		let finalIndent: string
		if (currentIndent.startsWith(searchBaseIndent)) {
			const extra = currentIndent.slice(searchBaseIndent.length)
			if (matchedUsesTabsOnly && extra.includes(" ") && !extra.includes("\t")) {
				finalIndent = formatIndentDelta(matchedIndent, extra.length)
			} else if (matchedUsesSpacesOnly && extra.includes("\t") && !extra.includes(" ")) {
				finalIndent = matchedIndent + " ".repeat(extra.length * INDENT_TAB_WIDTH)
			} else {
				finalIndent = matchedIndent + extra
			}
		} else if (searchBaseIndent.startsWith(currentIndent)) {
			const removedSuffix = searchBaseIndent.slice(currentIndent.length)
			if (matchedIndent.endsWith(removedSuffix)) {
				finalIndent = matchedIndent.slice(0, matchedIndent.length - removedSuffix.length)
			} else {
				finalIndent = dedentByWidth(matchedIndent, indentVisualWidth(removedSuffix))
			}
		} else {
			// Mixed tabs vs spaces between searchBaseIndent and currentIndent:
			// compute visual width delta relative to matchedIndent.
			const deltaWidth = indentVisualWidth(currentIndent) - indentVisualWidth(searchBaseIndent)
			finalIndent = formatIndentDelta(matchedIndent, deltaWidth)
		}

		return finalIndent + body
	})
}

export interface NoMatchErrorParams {
	resultLines: string[]
	startLine: number
	endLine: number
	bufferLines: number
	searchChunk: string
	bestMatchContent: string
	matchIndex: number
	bestMatchScore: number
	fuzzyThreshold: number
	wholeFileMatches: number[]
}

export function formatNoMatchError({
	resultLines,
	startLine,
	endLine,
	bufferLines,
	searchChunk,
	bestMatchContent,
	matchIndex,
	bestMatchScore,
	fuzzyThreshold,
	wholeFileMatches,
}: NoMatchErrorParams): string {
	const originalContentSection =
		startLine > 0 && endLine >= startLine
			? `\n\nOriginal Content:\n${addLineNumbers(
					resultLines
						.slice(
							Math.max(0, startLine - 1 - bufferLines),
							Math.min(resultLines.length, endLine + bufferLines),
						)
						.join("\n"),
					Math.max(1, startLine - bufferLines),
				)}`
			: `\n\nOriginal Content:\n${addLineNumbers(resultLines.join("\n"))}`

	const bestMatchSection = bestMatchContent
		? `\n\nBest Match Found:\n${addLineNumbers(bestMatchContent, matchIndex + 1)}`
		: `\n\nBest Match Found:\n(no match)`

	const lineRange = startLine ? ` at line: ${startLine}` : ""
	const duplicatesNote =
		wholeFileMatches.length > 1
			? `\n- The search content occurs ${wholeFileMatches.length} times in the file (at lines ${wholeFileMatches.map((index) => index + 1).join(", ")}); set :start_line: to the line where the one you want to change starts`
			: ""

	return `No sufficiently similar match found${lineRange} (${Math.floor(bestMatchScore * 100)}% similar, needs ${Math.floor(fuzzyThreshold * 100)}%)\n\nDebug Info:\n- Similarity Score: ${Math.floor(bestMatchScore * 100)}%\n- Required Threshold: ${Math.floor(fuzzyThreshold * 100)}%\n- Search Range: ${startLine ? `starting at line ${startLine}` : "start to end"}\n- Tried both standard and aggressive line number stripping${duplicatesNote}\n- Tip: Use the read_file tool to get the latest content of the file before attempting to use the apply_diff tool again, as the file content may have changed\n\nSearch Content:\n${searchChunk}${bestMatchSection}${originalContentSection}`
}
