import { distance } from "fastest-levenshtein"

import { splitFileLines } from "./compactRead"

/** Old_string lines compared when looking for the closest snippet. */
const SNIPPET_COMPARED_LINES = 12
/** File lines scanned for the closest snippet. */
const SNIPPET_SCANNED_LINES = 20_000
/** Characters of a line compared (longer lines are cut for the distance). */
const SNIPPET_COMPARED_CHARS = 200

export interface ClosestSnippet {
	/** 1-based first line of the window. */
	startLine: number
	/** The window's lines, raw (no line numbers, no `\r`). */
	lines: string[]
	/** Index into `lines` of the line most like old_string's line at the same position. */
	bestLine: number
}

/** A match as 1-based, inclusive file lines, for error texts. */
export interface MatchLines {
	startLine: number
	endLine: number
}

const collapseWhitespace = (line: string) => line.replace(/^[ \t]+|[ \t]+$/g, "").replace(/[ \t]+/g, " ")

function toLines(text: string): string[] {
	const endsWithNewline = text.endsWith("\n")
	const lines = text.split("\n")
	if (endsWithNewline) {
		lines.pop()
	}
	return lines
}

function lineSimilarity(a: string, b: string): number {
	if (a === b) {
		return 1
	}
	const left = a.slice(0, SNIPPET_COMPARED_CHARS)
	const right = b.slice(0, SNIPPET_COMPARED_CHARS)
	const longest = Math.max(left.length, right.length)
	return longest === 0 ? 1 : 1 - distance(left, right) / longest
}

/**
 * The window of the file most like old_string, line by line (Levenshtein
 * similarity of whitespace-collapsed lines, averaged over the window). The
 * earliest window wins a tie.
 */
export function findClosestSnippet(content: string, searched: string): ClosestSnippet | undefined {
	const fileLines = splitFileLines(content)
	if (fileLines.length === 0) {
		return undefined
	}
	const oldLines = toLines(searched.replace(/\r\n/g, "\n")).slice(0, SNIPPET_COMPARED_LINES)
	if (oldLines.length === 0) {
		return undefined
	}

	const scanned = fileLines.slice(0, SNIPPET_SCANNED_LINES).map(collapseWhitespace)
	const target = oldLines.map(collapseWhitespace)
	const window = Math.min(target.length, scanned.length)

	let bestStart = 0
	let bestScore = -1
	for (let start = 0; start + window <= scanned.length; start++) {
		let score = 0
		for (let offset = 0; offset < window; offset++) {
			score += lineSimilarity(target[offset], scanned[start + offset])
		}
		if (score > bestScore) {
			bestScore = score
			bestStart = start
		}
	}

	const lines = fileLines.slice(bestStart, bestStart + window)
	let bestLine = 0
	let bestLineScore = -1
	lines.forEach((line, offset) => {
		if (line.trim() === "") {
			return
		}
		const score = lineSimilarity(target[offset], scanned[bestStart + offset])
		if (score > bestLineScore) {
			bestLineScore = score
			bestLine = offset
		}
	})

	return { startLine: bestStart + 1, lines, bestLine }
}

/**
 * The last `count` lines of the file, trailing blank lines skipped, with the
 * 1-based number of the first one. Their text joined by "\n" occurs in the
 * LF-normalised file, so it is a valid old_string for appending.
 */
export function lastLines(content: string, count: number): { startLine: number; lines: string[] } {
	const fileLines = splitFileLines(content)
	let end = fileLines.length
	while (end > 0 && fileLines[end - 1].trim() === "") {
		end--
	}
	const start = Math.max(0, end - count)
	return { startLine: start + 1, lines: fileLines.slice(start, end) }
}

/**
 * The lines of a match plus the nearest non-blank line above it (within three
 * lines; below it when there is none above), as an example of an old_string
 * that tells the matches apart.
 */
export function matchWithContext(content: string, match: MatchLines): string {
	const fileLines = splitFileLines(content)
	let start = match.startLine - 1
	let end = Math.min(fileLines.length, match.endLine)
	const above = fileLines.slice(Math.max(0, start - 3), start)
	const aboveIndex = above.map((line) => line.trim() !== "").lastIndexOf(true)
	if (aboveIndex !== -1) {
		start = start - above.length + aboveIndex
	} else {
		const below = fileLines.slice(end, end + 3)
		const belowIndex = below.findIndex((line) => line.trim() !== "")
		if (belowIndex !== -1) {
			end = end + belowIndex + 1
		}
	}
	return fileLines.slice(start, end).join("\n")
}
