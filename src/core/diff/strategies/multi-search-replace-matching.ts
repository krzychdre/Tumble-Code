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
 * Returns every start index in `lines` where `searchChunk` matches with similarity 1, that is
 * exactly after normalizeString. Used to scan the whole file when the :start_line: hint is wrong,
 * so it skips fuzzySearch's Levenshtein work. normalizeString maps characters one by one and
 * collapses all whitespace, so normalizing each line once and joining the non-empty ones with a
 * space gives the same string as normalizing the joined chunk.
 */
export function findExactMatches(lines: string[], searchChunk: string): number[] {
	const target = normalizeString(searchChunk)
	const searchLen = searchChunk.split(/\r?\n/).length
	const matches: number[] = []
	if (target === "") {
		return matches
	}

	const normalizedLines = lines.map((line) => normalizeString(line))
	for (let i = 0; i + searchLen <= lines.length; i++) {
		const window = normalizedLines.slice(i, i + searchLen).filter((line) => line !== "")
		// Cheap reject before joining: the first non-empty line must open the target.
		const first = window[0] ?? ""
		if (!target.startsWith(first) || (target.length > first.length && target[first.length] !== " ")) {
			continue
		}
		if (window.join(" ") === target) {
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

/**
 * Reindents replacement lines relative to the indentation delta between the first matched line
 * and the first search line, preserving tabs/spaces from the matched original content.
 */
export function reindentReplacement(matchedLines: string[], searchLines: string[], replaceLines: string[]): string[] {
	const matchedIndent = matchedLines[0]?.match(/^[\t ]*/)?.[0] ?? ""
	const searchBaseIndent = searchLines[0]?.match(/^[\t ]*/)?.[0] ?? ""
	const searchBaseLevel = searchBaseIndent.length

	return replaceLines.map((line) => {
		// Get the current line's indentation relative to the search content
		const currentIndent = line.match(/^[\t ]*/)?.[0] ?? ""
		const relativeLevel = currentIndent.length - searchBaseLevel

		// If relative level is negative, remove indentation from matched indent
		// If positive, add to matched indent
		const finalIndent =
			relativeLevel < 0
				? matchedIndent.slice(0, Math.max(0, matchedIndent.length + relativeLevel))
				: matchedIndent + currentIndent.slice(searchBaseLevel)

		return finalIndent + line.trim()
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
		startLine !== undefined && endLine !== undefined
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
