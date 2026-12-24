/**
 * `read_file` output for the compact profile (small local models, see
 * `ai_plans/archive/2026-10/2026-10-10_19-36_compact-small-model-profile.md`).
 *
 * The default output puts `  N | ` in front of every line. A 4B model copied
 * that prefix into the text of its edits, so under compact the lines come back
 * raw and the line range sits once in the header:
 *
 *     File: notes.md (lines 1-400 of 950)
 *     <raw lines>
 *     [Truncated: showing lines 1-400 of 950. To read more, call read_file with {"path":"notes.md","offset":401,...}]
 *
 * Pure functions, no file system: `ReadFileTool` reads the file and calls them.
 */
import { charOffsetPastEndNote, takeReadWindow, type ReadRequest } from "../../../integrations/misc/read-window"

/** Most lines one compact read returns; a larger `limit` is capped to it. */
export const COMPACT_READ_MAX_LINES = 400

/** Most characters of file content one compact read returns. */
export const COMPACT_READ_MAX_CHARS = 16_000

/**
 * The lines of a text file as an editor counts them: a trailing newline does
 * not start an extra line, and the `\r` of a CRLF line ending is dropped (the
 * edit tool matches on LF-normalised text anyway).
 */
export function splitFileLines(content: string): string[] {
	if (content === "") {
		return []
	}
	const lines = content.split("\n")
	if (lines[lines.length - 1] === "") {
		lines.pop()
	}
	return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
}

/**
 * The compact `limit`: the model's value when it is a positive number, capped
 * at `COMPACT_READ_MAX_LINES`, otherwise the cap itself. Small models invent
 * `limit: 2000` (strict schemas made every property required) or send null.
 */
export function compactReadLimit(limit: unknown): number {
	const value = typeof limit === "string" ? Number(limit) : limit
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
		return COMPACT_READ_MAX_LINES
	}
	return Math.min(Math.floor(value), COMPACT_READ_MAX_LINES)
}

/**
 * The compact `offset`: 1-based, and anything below 1 (a 0-based guess, null,
 * garbage) reads from the first line instead of failing.
 */
export function compactReadOffset(offset: unknown): number {
	const value = typeof offset === "string" ? Number(offset) : offset
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
		return 1
	}
	return Math.floor(value)
}

/**
 * One file (or one slice of it) in the compact format, header line included.
 *
 * @param content The whole file content.
 * @param request The path as the model wrote it, `offset` from `compactReadOffset` and `limit` from `compactReadLimit`.
 * @param maxChars Most characters of file content to show.
 */
export function formatCompactRead(content: string, request: ReadRequest, maxChars: number): string {
	const lines = splitFileLines(content)
	const { path, offset } = request

	if (lines.length === 0) {
		return `File: ${path} (empty file)`
	}

	if (offset > lines.length) {
		return `File: ${path} (${lines.length} lines)\nNote: offset ${offset} is past the end of the file. Use an offset from 1 to ${lines.length}.`
	}

	const pastEnd = charOffsetPastEndNote(lines, request)
	if (pastEnd) {
		return `File: ${path} (${lines.length} lines)\n${pastEnd}`
	}

	const { texts, shown, nextCall } = takeReadWindow(lines, request, maxChars)
	const truncation = nextCall ? `\n[Truncated: showing ${shown}. To read more, call ${nextCall}]` : ""

	return `File: ${path} (${shown})\n${texts.join("\n")}${truncation}`
}
