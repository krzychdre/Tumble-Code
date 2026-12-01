/**
 * What a dream MERGE, DROP or CONFLICT answer writes, after the code checked it.
 *
 * The small model only classifies a pair and copies sentences. The code
 * accepts a MERGE only when the merged text keeps the distinctive facts of
 * both notes, a DROP only when the kept note holds those of the dropped one,
 * and a CONFLICT only when its two sentences really are in the notes; the
 * date it writes is the model's only when the newer note backs it.
 * Every note edited in place is copied to `.archive/` first; a note outdated
 * as a whole moves there itself, with the reason on its first line.
 */

import { type DreamNote } from "./dreamCandidates"
import {
	archiveMemory,
	copyToArchive,
	editIndexHook,
	readDescription,
	renderDescription,
	replaceNoteKeepingAge,
	rewriteMemoryBody,
	setIndexHook,
} from "./memoryFiles"

/** Share of each original's distinctive facts a merged text must keep. */
const MIN_FACT_COVERAGE = 0.9
/** A quoted sentence shorter than this could match anywhere. */
const MIN_QUOTE_WORDS = 3
const FRONTMATTER_RE = /^---\s*\n[\s\S]*?\n---\s*\n?/

export interface MergeAnswer {
	description: string
	body: string
}

export interface ConflictAnswer {
	scope: "part" | "whole"
	old: string
	new: string
	/** The model's `YYYY-MM-DD`, or undefined for UNKNOWN. */
	since: string | undefined
}

/** When the older statement stopped holding: the model's date, or the newer note's date as an upper bound. */
interface Boundary {
	day: string
	exact: boolean
}

function bodyOf(note: DreamNote): string {
	return note.content.replace(FRONTMATTER_RE, "")
}

// --- MERGE -----------------------------------------------------------------

const FACT_PATTERNS = [
	/`([^`\n]+)`/g, // code spans
	/([A-Za-z0-9]+(?:[_./-][A-Za-z0-9]+)+)/g, // paths, file names, identifiers, link names, dates
	/(?<![\w.-])(\d{2,})(?![\w.-])/g, // numbers
]

/** The facts a merge must not lose; a note without any falls back to its long words. */
function distinctiveFacts(body: string): Set<string> {
	const facts = new Set<string>()
	for (const re of FACT_PATTERNS) {
		for (const m of body.matchAll(re)) facts.add(m[1].trim().toLowerCase())
	}
	if (facts.size === 0) {
		for (const [word] of body.toLowerCase().matchAll(/\p{L}{5,}/gu)) facts.add(word)
	}
	return facts
}

function keepsFacts(original: string, merged: string): boolean {
	const facts = distinctiveFacts(original)
	const text = merged.toLowerCase()
	let kept = 0
	for (const fact of facts) if (text.includes(fact)) kept++
	return kept >= MIN_FACT_COVERAGE * facts.size
}

/** Why a DROP is refused, or undefined when the kept note holds the distinctive facts of the dropped one. */
export function checkDrop(dropped: DreamNote, kept: DreamNote): string | undefined {
	return keepsFacts(bodyOf(dropped), kept.content)
		? undefined
		: `${kept.header.filename} lacks facts of ${dropped.header.filename}`
}

/** Why a merge is refused, or undefined when it keeps the facts of both notes. */
export function checkMerge(pair: [DreamNote, DreamNote], merged: MergeAnswer): string | undefined {
	const text = `${merged.description}\n${merged.body}`
	const lost = pair.filter((note) => !keepsFacts(bodyOf(note), text))
	return lost.length > 0
		? `the merged text loses facts of ${lost.map((n) => n.header.filename).join(", ")}`
		: undefined
}

/** The older file keeps its name, gets the merged text and the newer file's name; the newer file is archived. */
export async function writeMerge(
	memoryDir: string,
	[older, newer]: [DreamNote, DreamNote],
	merged: MergeAnswer,
	today: string,
): Promise<string[]> {
	await copyToArchive(memoryDir, older.header.filePath)
	await rewriteMemoryBody(
		older.header,
		`${merged.body.trim()}\n\nMerged from ${newer.name} on ${today}.`,
		merged.description,
	)
	await setIndexHook(memoryDir, older.header.filename, merged.description)
	await archiveMemory(memoryDir, newer.header)
	return [older.header.filePath, newer.header.filePath]
}

// --- CONFLICT --------------------------------------------------------------

function normalize(text: string): string {
	return text
		.toLowerCase()
		.replace(/[*`_]/g, "")
		.replace(/[\u2018\u2019]/g, "'")
		.replace(/[\u201c\u201d]/g, '"')
		.replace(/\s+/g, " ")
		.trim()
}

/** Whether `sentence` is copied from `content`, ignoring case, spacing, markdown marks and surrounding quotes. */
function isQuotedFrom(sentence: string, content: string): boolean {
	const quote = normalize(sentence)
		.replace(/^["']+|["']+$/g, "")
		.replace(/[.;:,]+$/, "")
		.trim()
	return quote.split(" ").length >= MIN_QUOTE_WORDS && normalize(content).includes(quote)
}

/** The boundary to write, or why the answer is refused. */
export function checkConflict(
	[older, newer]: [DreamNote, DreamNote],
	answer: ConflictAnswer,
): { refusal: string } | { boundary: Boundary } {
	if (!isQuotedFrom(answer.old, older.content))
		return { refusal: `OLD is not a sentence of ${older.header.filename}` }
	if (!isQuotedFrom(answer.new, newer.content))
		return { refusal: `NEW is not a sentence of ${newer.header.filename}` }
	const since = answer.since
	const backed = since !== undefined && newer.content.includes(since) && since <= newer.day && since >= older.day
	return { boundary: backed ? { day: since, exact: true } : { day: newer.day, exact: false } }
}

/** Whether the older note already says the newer one superseded it. */
export function isSettledConflict(older: DreamNote, newer: DreamNote): boolean {
	return older.content
		.split("\n")
		.some((line) => /^> (?:Superseded|Outdated) /.test(line) && line.includes(`[[${newer.name}]]`))
}

/** A line at the top of the body, after the drift check's line when there is one. */
function insertAtTop(body: string, line: string): string {
	const lead = /^\s*/.exec(body)?.[0] ?? ""
	const rest = body.slice(lead.length)
	const drift = /^> Checked against [^\n]*\n/.exec(rest)
	if (drift) return `${lead}${drift[0]}${line}\n${rest.slice(drift[0].length)}`
	return `${lead}${line}\n\n${rest}`
}

function appendToDescription(head: string, suffix: string): string {
	const desc = readDescription(head)
	if (!desc) return head
	return (
		head.slice(0, desc.at) + renderDescription(desc, desc.value + suffix) + head.slice(desc.at + desc.line.length)
	)
}

/** Rewrite a note in place, keeping its mtime: the drift check reads the note's day from it. */
async function editKeepingAge(note: DreamNote, edit: (head: string, body: string) => [string, string]): Promise<void> {
	const head = FRONTMATTER_RE.exec(note.content)?.[0] ?? ""
	const [newHead, newBody] = edit(head, note.content.slice(head.length))
	await replaceNoteKeepingAge(note.header.filePath, note.content, newHead + newBody)
}

/**
 * The newer note gets a dated history line. The older note gets a dated
 * warning at the top; SCOPE PART also marks its description and index line,
 * SCOPE WHOLE moves it to the archive.
 */
export async function writeConflict(
	memoryDir: string,
	[older, newer]: [DreamNote, DreamNote],
	answer: ConflictAnswer,
	{ day, exact }: Boundary,
): Promise<string[]> {
	const whole = answer.scope === "whole"
	const olderLink = whole ? `[[${older.name}]] (archived)` : `[[${older.name}]]`
	await copyToArchive(memoryDir, newer.header.filePath)
	await editKeepingAge(newer, (head, body) => [
		head,
		`${body.trimEnd()}\n\nHistory: until ${exact ? "" : "no later than "}${day} "${answer.old}" (${olderLink}).\n`,
	])

	if (whole) {
		const line = `> Outdated ${exact ? "since" : "no later than"} ${day}: replaced by [[${newer.name}]]. "${answer.old}" held until then; since then: "${answer.new}".`
		await editKeepingAge(older, (head, body) => [head, insertAtTop(body, line)])
		await archiveMemory(memoryDir, older.header)
	} else {
		const line = `> Superseded ${exact ? "on" : "no later than"} ${day}: "${answer.old}" held until then. Since then: "${answer.new}" (see [[${newer.name}]]).`
		const suffix = ` (partly superseded ${exact ? "" : "by "}${day}, see ${newer.name})`
		await copyToArchive(memoryDir, older.header.filePath)
		await editKeepingAge(older, (head, body) => [appendToDescription(head, suffix), insertAtTop(body, line)])
		await editIndexHook(memoryDir, older.header.filename, (hook) => hook + suffix)
	}
	return [older.header.filePath, newer.header.filePath]
}
