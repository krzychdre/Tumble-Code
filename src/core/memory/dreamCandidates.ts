/**
 * The dream's candidate pairs: memories that probably cover one topic, found
 * by code (TF-IDF cosine over the whole note), and the answers already given
 * about them ({@link PAIR_STATE_FILE}), so every run moves on to new pairs.
 */

import { createHash } from "crypto"
import fs from "fs/promises"

import { parseFrontmatter } from "./frontmatter"
import { type MemoryHeader } from "./memoryScan"
import { daysBetween, isDay, readStateEntries, writeStateEntries } from "./stateFile"

/** Cosine similarity at or above which two memories are asked about. */
const CANDIDATE_SIMILARITY = 0.22
/** The pair answers, next to the memories. */
export const PAIR_STATE_FILE = ".dream-pairs.json"
/** A KEEP is asked again after this long, even when neither note changed. */
const KEEP_RECHECK_DAYS = 60

// Filler plus the status vocabulary project memories share ("MERGED to main
// via squash", "branch pushed"): on a real 77-memory store these words alone
// paired unrelated topics.
const STOPWORDS = new Set(
	(
		"the and for with that this from into not are was but its use user feedback project reference " +
		"when what how why all one new now has have via per any can never always " +
		"merged main branch branches pushed stack stacked squash live deployed copy after before still see " +
		"fixed open done local"
	).split(" "),
)

/** A memory with its full text, as the dream compares and edits it. */
export interface DreamNote {
	header: MemoryHeader
	content: string
	/** The frontmatter `name`, the target of `[[links]]` between notes; the file name without `.md` when absent or not a slug. */
	name: string
	/** The latest day the note itself states (see {@link writtenDay}). */
	day: string
}

const FRONTMATTER_RE = /^---\s*\n[\s\S]*?\n---\s*\n?/
// Dates the dream itself writes: the drift check's "on <today>" and the claim check's "[resolved <today>".
const DREAM_DATES_RE = /(?:> Checked against \S+ on |\[resolved )\d{4}-\d{2}-\d{2}/g
const DATE_RE = /(?<!\d)(\d{4}-\d{2}-\d{2})(?!\d)/g

function isoDay(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10)
}

/**
 * The latest `YYYY-MM-DD` the note states (body, description, `modified:`, the
 * drift line's "note from"), not later than its mtime; the mtime day when it
 * states none. Extraction's `Update` lines and the dream's own edits bump the
 * mtime, so the mtime alone says which note was touched last, not which one
 * holds the later decision.
 */
function writtenDay(content: string, mtimeMs: number): string {
	const latest = isoDay(mtimeMs)
	let day = ""
	for (const [, d] of content.replace(DREAM_DATES_RE, "").matchAll(DATE_RE)) {
		if (d > day && d <= latest && !Number.isNaN(Date.parse(d))) day = d
	}
	return day || latest
}

export async function loadDreamNotes(memories: ReadonlyArray<MemoryHeader>): Promise<DreamNote[]> {
	return Promise.all(
		memories.map(async (header) => {
			const content = await fs.readFile(header.filePath, "utf-8")
			const data = parseFrontmatter(content).data
			const declared = data.name ?? ""
			// Some notes carry a title as `name`; a link needs a slug.
			const name = /^[\w.-]+$/.test(declared) ? declared : header.filename.replace(/\.md$/, "")
			const description = data.description ?? null
			const freshHeader = description === header.description ? header : { ...header, description }
			return { header: freshHeader, content, name, day: writtenDay(content, freshHeader.mtimeMs) }
		}),
	)
}

/** Topic words: file name parts, description and body, minus filler, status words and pure numbers. */
function noteTokens(note: DreamNote): string[] {
	const name = note.header.filename.replace(/\.md$/, "").replace(/[_-]+/g, " ")
	const body = note.content.replace(FRONTMATTER_RE, "")
	const text = `${name} ${note.header.description ?? ""} ${body}`.toLowerCase()
	const tokens: string[] = []
	for (const [raw] of text.matchAll(/[a-z][a-z0-9_./-]{2,}/g)) {
		const word = raw.replace(/[._/-]+$/, "")
		if (word.length >= 3 && !STOPWORDS.has(word)) tokens.push(word)
	}
	return tokens
}

/** Normalized TF-IDF vectors, weight `(1 + ln tf) * ln(N / df)`. */
function tfidfVectors(notes: ReadonlyArray<DreamNote>): Array<Map<string, number>> {
	const counts = notes.map((note) => {
		const tf = new Map<string, number>()
		for (const word of noteTokens(note)) tf.set(word, (tf.get(word) ?? 0) + 1)
		return tf
	})
	const df = new Map<string, number>()
	for (const tf of counts) for (const word of tf.keys()) df.set(word, (df.get(word) ?? 0) + 1)
	return counts.map((tf) => {
		const vector = new Map<string, number>()
		let norm = 0
		for (const [word, n] of tf) {
			const docs = df.get(word) ?? 0
			const weight = (1 + Math.log(n)) * Math.log(notes.length / docs)
			norm += weight * weight
			// A word of one note cannot link two notes, but it stays in the norm: a short note
			// that shares one common word with another must not score as their twin.
			if (docs >= 2 && weight > 0) vector.set(word, weight)
		}
		norm = Math.sqrt(norm)
		for (const [word, weight] of vector) vector.set(word, weight / norm)
		return vector
	})
}

function cosine(a: Map<string, number>, b: Map<string, number>): number {
	const [small, large] = a.size <= b.size ? [a, b] : [b, a]
	let sum = 0
	for (const [word, weight] of small) sum += weight * (large.get(word) ?? 0)
	return sum
}

/**
 * Pairs of same-type memories that probably cover one topic, most similar
 * first, each memory in at most one pair, older note first. `isSettled` skips
 * pairs already answered. Pure code, no model call.
 */
export function findDreamCandidates(
	notes: ReadonlyArray<DreamNote>,
	isSettled: (older: DreamNote, newer: DreamNote) => boolean,
): Array<[DreamNote, DreamNote]> {
	const vectors = tfidfVectors(notes)
	const scored: Array<{ i: number; j: number; score: number }> = []
	for (let i = 0; i < notes.length; i++) {
		for (let j = i + 1; j < notes.length; j++) {
			const ti = notes[i].header.type
			const tj = notes[j].header.type
			if (ti && tj && ti !== tj) continue
			const score = cosine(vectors[i], vectors[j])
			if (score >= CANDIDATE_SIMILARITY) scored.push({ i, j, score })
		}
	}
	scored.sort((a, b) => b.score - a.score)
	const used = new Set<number>()
	const pairs: Array<[DreamNote, DreamNote]> = []
	for (const { i, j } of scored) {
		if (used.has(i) || used.has(j)) continue
		const pair = olderFirst(notes[i], notes[j])
		if (isSettled(...pair)) continue
		used.add(i)
		used.add(j)
		pairs.push(pair)
	}
	return pairs
}

/** Older first: a merge keeps the older file, whose name other notes link to. */
function olderFirst(a: DreamNote, b: DreamNote): [DreamNote, DreamNote] {
	if (a.day !== b.day) return a.day < b.day ? [a, b] : [b, a]
	return a.header.mtimeMs <= b.header.mtimeMs ? [a, b] : [b, a]
}

// --- Remembered answers -----------------------------------------------------

export type PairVerdict = "keep" | "refused"
interface PairEntry {
	at: string
	verdict: PairVerdict
	files: [string, string]
}
export type PairState = Record<string, PairEntry>

function isPairEntry(entry: unknown): entry is PairEntry {
	const e = entry as Partial<PairEntry> | null
	return (
		isDay(e?.at) &&
		(e?.verdict === "keep" || e?.verdict === "refused") &&
		Array.isArray(e?.files) &&
		e.files.length === 2 &&
		e.files.every((f) => typeof f === "string")
	)
}

/** Both file names and both contents: an edit of either note makes the pair new. */
function pairKey(a: DreamNote, b: DreamNote): string {
	const [x, y] = a.header.filename <= b.header.filename ? [a, b] : [b, a]
	return createHash("sha1")
		.update([x.header.filename, y.header.filename, x.content, y.content].join("\u0000"))
		.digest("hex")
}

export function readPairState(memoryDir: string): Promise<PairState> {
	return readStateEntries(memoryDir, PAIR_STATE_FILE, isPairEntry)
}

/** Whether this pair, as it reads now, was answered: KEEP for {@link KEEP_RECHECK_DAYS}, a refusal until an edit. */
export function isAnswered(state: PairState, a: DreamNote, b: DreamNote, today: string): boolean {
	const entry = state[pairKey(a, b)]
	if (!entry) return false
	return entry.verdict === "refused" || daysBetween(entry.at, today) < KEEP_RECHECK_DAYS
}

export function rememberPair(state: PairState, a: DreamNote, b: DreamNote, verdict: PairVerdict, today: string) {
	state[pairKey(a, b)] = { at: today, verdict, files: [a.header.filename, b.header.filename] }
}

/**
 * Keep only the answers that still describe two existing, unchanged notes;
 * `before` is the state as read, serialized, so an unchanged state is not rewritten.
 */
export async function writePairState(
	memoryDir: string,
	state: PairState,
	notes: ReadonlyArray<DreamNote>,
	before: string,
): Promise<void> {
	const byName = new Map(notes.map((n) => [n.header.filename, n]))
	const kept: PairState = {}
	for (const [key, entry] of Object.entries(state)) {
		const [a, b] = entry.files.map((f) => byName.get(f))
		if (a && b && pairKey(a, b) === key) kept[key] = entry
	}
	if (JSON.stringify(kept) === before) return
	await writeStateEntries(memoryDir, PAIR_STATE_FILE, kept)
}
