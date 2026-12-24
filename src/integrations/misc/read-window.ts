/**
 * The part of a file one read_file result shows, and the call that reads on.
 *
 * Every cut names its next call with both a line and a character. A line number
 * alone would trap the model in a file that is one very long line: it could only
 * ask for the start of that line again.
 *
 * Lines and characters are 1-based, as in the read_file parameters. A character
 * is a UTF-16 unit, but a cut never splits a surrogate pair (an emoji).
 */
import { MAX_LINE_LENGTH } from "../../core/prompts/tools/native-tools/read_file"

/** What to read, in the terms of a read_file call. */
export interface ReadRequest {
	/** The path as the model writes it; it goes into the follow-up calls. */
	path: string
	/** First line. */
	offset: number
	/** First character of that line (default: 1). */
	charOffset?: number
	/** Most lines to read. */
	limit: number
}

export interface ReadWindow {
	/** The text shown of each line, starting at the requested one. */
	texts: string[]
	/** Last line shown. */
	lastLine: number
	/** What is shown, for example "lines 5-7 of 30". */
	shown: string
	/** Whether the first line is shown from a later character than its first. */
	startsInsideLine: boolean
	/** The read_file call, ready to copy, that reads on after this window. */
	nextCall?: string
}

/** The follow-up call as the model should send it. */
function readCall(path: string, offset: number, charOffset: number, limit: number): string {
	return `read_file with ${JSON.stringify({ path, offset, char_offset: charOffset, limit })}`
}

/** `index`, or one less when a cut there would split a surrogate pair. */
function pairSafe(text: string, index: number): number {
	return /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(index - 1, index + 1)) ? index - 1 : index
}

/** A line over the length limit, with the call that reads its rest (`limit` 1: the lines after it are shown). */
function clipLongLine(path: string, line: string, lineNumber: number): string {
	if (line.length <= MAX_LINE_LENGTH) {
		return line
	}
	const end = pairSafe(line, MAX_LINE_LENGTH)
	return (
		`${line.slice(0, end)}... [Line ${lineNumber} is cut here: characters 1-${end} of ${line.length} are shown. ` +
		`To read the rest of this line, call ${readCall(path, lineNumber, end + 1, 1)}]`
	)
}

/**
 * Take the lines a request names, up to about `maxChars` characters of text.
 *
 * Long lines are clipped, except the first one when the request starts inside
 * it: that is the follow-up of a clip, so it runs to its end or to `maxChars`.
 * The first line is always shown, so every read makes progress.
 *
 * @param lines All lines of the file; `request.offset` must be one of them.
 */
export function takeReadWindow(lines: string[], request: ReadRequest, maxChars: number): ReadWindow {
	const { path, offset, limit } = request
	const firstLine = lines[offset - 1]
	const start = pairSafe(firstLine, (request.charOffset ?? 1) - 1)
	const startsInsideLine = start > 0
	const end = startsInsideLine ? pairSafe(firstLine, Math.min(firstLine.length, start + maxChars)) : firstLine.length
	const isCutInsideLine = end < firstLine.length

	const texts = [startsInsideLine ? firstLine.slice(start, end) : clipLongLine(path, firstLine, offset)]
	let chars = texts[0].length + 1
	const lineCount = isCutInsideLine ? 1 : limit
	for (const line of lines.slice(offset, offset - 1 + lineCount)) {
		const text = clipLongLine(path, line, offset + texts.length)
		if (chars + text.length + 1 > maxChars) {
			break
		}
		texts.push(text)
		chars += text.length + 1
	}

	const lastLine = offset + texts.length - 1
	let nextCall: string | undefined
	if (isCutInsideLine) {
		nextCall = readCall(path, offset, end + 1, limit)
	} else if (lastLine < lines.length && !(startsInsideLine && limit === 1)) {
		// The rest of one clipped line needs no next call: the read that clipped it showed what follows.
		nextCall = readCall(path, lastLine + 1, 1, limit)
	}

	let shown = `lines ${offset}-${lastLine} of ${lines.length}`
	if (startsInsideLine) {
		shown += `, line ${offset} from character ${start + 1} to ${end} of ${firstLine.length}`
	}
	return { texts, lastLine, shown, startsInsideLine, nextCall }
}

/** The answer to a `charOffset` after the last character of its line, or undefined when there is text to read. */
export function charOffsetPastEndNote(lines: string[], { path, offset, charOffset, limit }: ReadRequest) {
	const { length } = lines[offset - 1]
	if (!charOffset || charOffset <= Math.max(1, length)) {
		return undefined
	}
	return `Note: char_offset ${charOffset} is past the end of line ${offset}, which has ${length} characters. To read from the start of that line, call ${readCall(path, offset, 1, limit)}`
}

/** What a window leaves out and the call that reads on; undefined when it is the plain start-to-end read. */
export function readWindowNotice({ shown, startsInsideLine, nextCall }: ReadWindow): string | undefined {
	if (nextCall) {
		return `IMPORTANT: File content truncated.\nStatus: Showing ${shown}.\nTo read more: call ${nextCall}`
	}
	return startsInsideLine ? `Status: Showing ${shown}.` : undefined
}

/** Put the line number in front of each text. */
export function numberLines(texts: string[], firstLine: number): string {
	const width = String(firstLine + texts.length - 1).length
	return texts.map((text, index) => `${String(firstLine + index).padStart(width, " ")} | ${text}`).join("\n")
}
