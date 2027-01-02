/**
 * Deterministic memory-file operations for the background writers.
 *
 * The writers used to be agents that edited the memory directory through
 * read_file / write_to_file. Now the model only answers a small question and
 * this module does every file operation: naming, frontmatter, the MEMORY.md
 * index line, appending to an existing memory, archiving a merged one. A weak
 * model cannot produce a malformed file or a write outside the memory
 * directory, because it never writes a file.
 *
 * Nothing is deleted: a memory the dream folds into another one moves to
 * {@link ARCHIVE_DIR_NAME}, which the scan skips. The directory can be shared
 * with Claude Code (the agent-interchange memory dir), so a wrong merge by a
 * small model must stay recoverable.
 */

import { constants as fsConstants } from "fs"
import fs from "fs/promises"
import { basename, join } from "path"

import { withLockedJsonTransaction, writeFileAtomic } from "@tumble-code/core/fs"

import { type MemoryType } from "./memoryTypes"
import { type MemoryHeader } from "./memoryScan"
import { ENTRYPOINT_NAME } from "./memoryPrompt"

export const ARCHIVE_DIR_NAME = ".archive"

const MAX_SLUG_CHARS = 60
const MAX_DESCRIPTION_CHARS = 200

/** A memory as the model proposed it, before it becomes a file. */
export interface MemoryDraft {
	type: MemoryType
	/** The model's short name; slugified before use. */
	name: string
	/** One-line summary (frontmatter `description`, index hook). */
	description: string
	body: string
}

/** Lowercase `[a-z0-9_]` slug, or "" when nothing usable is left. */
export function slugifyMemoryName(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/\.md$/, "")
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, MAX_SLUG_CHARS)
		.replace(/_+$/, "")
}

/** The file name for a new memory: `<type>_<slug>.md`, the convention of the existing files. */
export function memoryFileName(type: MemoryType, slug: string): string {
	return slug.startsWith(`${type}_`) ? `${slug}.md` : `${type}_${slug}.md`
}

function oneLine(text: string, max = MAX_DESCRIPTION_CHARS): string {
	const flat = text.replace(/\s+/g, " ").trim()
	return flat.length <= max ? flat : flat.slice(0, max).trimEnd()
}

export function renderMemoryFile(draft: MemoryDraft, slug: string): string {
	return [
		"---",
		`name: ${slug}`,
		`description: ${oneLine(draft.description)}`,
		`type: ${draft.type}`,
		"---",
		"",
		draft.body.trim(),
		"",
	].join("\n")
}

/**
 * The existing memory a draft names, if any. The model is told to reuse a
 * file name to add to a memory; accept it with or without the type prefix
 * and the `.md` suffix.
 */
export function findExistingMemory(
	draft: MemoryDraft,
	existing: ReadonlyArray<MemoryHeader>,
): MemoryHeader | undefined {
	const slug = slugifyMemoryName(draft.name)
	if (!slug) return undefined
	const candidates = new Set([slug, slugifyMemoryName(memoryFileName(draft.type, slug))])
	return existing.find((m) => candidates.has(slugifyMemoryName(m.filename)))
}

/**
 * Write one draft: append it to the memory it names, or create a new file and
 * index it. Returns the absolute path written, or undefined when the draft had
 * no usable name.
 */
export async function saveMemoryDraft(
	memoryDir: string,
	draft: MemoryDraft,
	existing: ReadonlyArray<MemoryHeader>,
	today: string,
): Promise<string | undefined> {
	const match = findExistingMemory(draft, existing)
	if (match) {
		const addition = [draft.description, draft.body]
			.map((s) => s.trim())
			.filter((s, i, all) => s && all.indexOf(s) === i)
			.join("\n")
		await fs.appendFile(match.filePath, `\n\nUpdate ${today}: ${addition}\n`, "utf-8")
		return match.filePath
	}
	const slug = slugifyMemoryName(draft.name)
	if (!slug) return undefined
	const filename = memoryFileName(draft.type, slug)
	const filePath = join(memoryDir, filename)
	await fs.mkdir(memoryDir, { recursive: true })
	// `wx`: never clobber a file the scan missed (e.g. past the scan cap).
	try {
		await fs.writeFile(filePath, renderMemoryFile(draft, slug), { encoding: "utf-8", flag: "wx" })
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
		await fs.appendFile(filePath, `\n\nUpdate ${today}: ${draft.body.trim()}\n`, "utf-8")
		return filePath
	}
	await appendIndexLine(memoryDir, filename, slug, draft.description)
	return filePath
}

export function indexLine(filename: string, title: string, description: string): string {
	return `- [${title}](${filename}) - ${oneLine(description, 150)}`
}

async function readIndex(indexPath: string): Promise<string> {
	try {
		return await fs.readFile(indexPath, "utf-8")
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return ""
		throw e
	}
}

/**
 * Read-modify-write MEMORY.md under an inter-process lock and replace it
 * atomically: the extraction and the dream of other windows and of the CLI
 * edit it too. `edit` gets the current text and returns the new one. Returns
 * the new text, or undefined when `edit` changed nothing.
 */
async function updateIndex(memoryDir: string, edit: (index: string) => string): Promise<string | undefined> {
	const indexPath = join(memoryDir, ENTRYPOINT_NAME)
	return withLockedJsonTransaction(indexPath, indexPath, async () => {
		const current = await readIndex(indexPath)
		const next = edit(current)
		if (next === current) return undefined
		await writeFileAtomic(indexPath, next)
		return next
	})
}

async function appendIndexLine(memoryDir: string, filename: string, title: string, description: string) {
	await updateIndex(memoryDir, (current) => {
		if (linkedFiles(current).has(filename)) return current
		const separator = current.length === 0 || current.endsWith("\n") ? "" : "\n"
		return `${current}${separator}${indexLine(filename, title, description)}\n`
	})
}

const INDEX_LINK_RE = /\]\(([^)\s]+\.md)\)/

/** A link to a note of the memory dir: a bare file name, not a path, URL or other document. */
function isNoteLink(link: string): boolean {
	return !/[\\/:]/.test(link)
}

function linkedFiles(index: string): Set<string> {
	const files = new Set<string>()
	for (const line of index.split("\n")) {
		const m = INDEX_LINK_RE.exec(line)
		if (m) files.add(m[1])
	}
	return files
}

/**
 * Keep MEMORY.md in step with the files: drop the list lines that link a note
 * of the memory dir that is gone and add a line for each memory the index does
 * not mention. Lines are never rewritten, so hand-written hooks survive, and a
 * line linking anything else (`../plan.md`, `docs/a.md`, a URL) stays. Returns
 * the number of lines removed plus added.
 */
export async function syncMemoryIndex(memoryDir: string, memories: ReadonlyArray<MemoryHeader>): Promise<number> {
	const present = new Set(memories.map((m) => m.filename))
	let changes = 0
	await updateIndex(memoryDir, (current) => {
		let attemptChanges = 0
		const kept = current.split("\n").filter((line) => {
			const m = /^\s*[-*]\s/.test(line) ? INDEX_LINK_RE.exec(line) : null
			if (m && isNoteLink(m[1]) && !present.has(m[1])) {
				attemptChanges++
				return false
			}
			return true
		})
		const linked = linkedFiles(current)
		const missing = memories
			.filter((m) => !linked.has(m.filename))
			.map((m) => indexLine(m.filename, basename(m.filename, ".md"), m.description ?? ""))
		attemptChanges += missing.length
		changes = attemptChanges
		if (attemptChanges === 0) return current
		let text = kept.join("\n").replace(/\n+$/, "")
		if (missing.length > 0) text = `${text}${text ? "\n" : ""}${missing.join("\n")}`
		return `${text}\n`
	})
	return changes
}

const MAX_ARCHIVE_COLLISION_ATTEMPTS = 1000

function archiveCandidatePath(archiveDir: string, stamp: number, name: string, counter: number): string {
	return counter === 0 ? join(archiveDir, `${stamp}_${name}`) : join(archiveDir, `${stamp}_${counter}_${name}`)
}

function archiveExhaustedError(archiveDir: string, stamp: number, name: string): Error {
	return new Error(
		`Could not allocate an archive destination for "${archiveCandidatePath(archiveDir, stamp, name, 0)}" after ${MAX_ARCHIVE_COLLISION_ATTEMPTS} attempts`,
	)
}

async function nextFreeArchivePath(archiveDir: string, stamp: number, name: string): Promise<string> {
	for (let counter = 0; counter < MAX_ARCHIVE_COLLISION_ATTEMPTS; counter++) {
		const candidate = archiveCandidatePath(archiveDir, stamp, name, counter)
		try {
			await fs.access(candidate)
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return candidate
			throw e
		}
	}
	throw archiveExhaustedError(archiveDir, stamp, name)
}

/** Move a memory into the archive directory (recoverable, invisible to the scan). */
export async function archiveMemory(memoryDir: string, memory: MemoryHeader): Promise<void> {
	const archiveDir = join(memoryDir, ARCHIVE_DIR_NAME)
	await fs.mkdir(archiveDir, { recursive: true })
	const name = basename(memory.filename)
	const stamp = Date.now()
	for (let counter = 0; counter < MAX_ARCHIVE_COLLISION_ATTEMPTS; counter++) {
		const target = archiveCandidatePath(archiveDir, stamp, name, counter)
		try {
			await fs.link(memory.filePath, target)
			await fs.unlink(memory.filePath)
			return
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code
			if (code === "EEXIST") continue
			if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP") {
				const fallback = await nextFreeArchivePath(archiveDir, stamp, name)
				await fs.rename(memory.filePath, fallback)
				return
			}
			throw e
		}
	}
	throw archiveExhaustedError(archiveDir, stamp, name)
}

/** Copy a file into the archive directory before an in-place edit, so the edit stays recoverable. */
export async function copyToArchive(memoryDir: string, filePath: string): Promise<void> {
	const archiveDir = join(memoryDir, ARCHIVE_DIR_NAME)
	await fs.mkdir(archiveDir, { recursive: true })
	const name = basename(filePath)
	const stamp = Date.now()
	for (let counter = 0; counter < MAX_ARCHIVE_COLLISION_ATTEMPTS; counter++) {
		const target = archiveCandidatePath(archiveDir, stamp, name, counter)
		try {
			await fs.copyFile(filePath, target, fsConstants.COPYFILE_EXCL)
			return
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "EEXIST") continue
			throw e
		}
	}
	throw archiveExhaustedError(archiveDir, stamp, name)
}

// --- Frontmatter description and index line --------------------------------

const DESCRIPTION_LINE_RE = /^description:[ \t]*(.*)$/m

export interface DescriptionLine {
	/** Offset of the line in the frontmatter text. */
	at: number
	line: string
	value: string
	quoted: boolean
	/** Trailing characters of the line kept as they were (a `\r`, spaces). */
	tail: string
}

export function readDescription(head: string): DescriptionLine | undefined {
	const m = DESCRIPTION_LINE_RE.exec(head)
	if (!m) return undefined
	const raw = m[1].trimEnd()
	const tail = m[1].slice(raw.length)
	if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
		let value: string
		try {
			value = JSON.parse(raw)
		} catch {
			value = raw.slice(1, -1)
		}
		return { at: m.index, line: m[0], value, quoted: true, tail }
	}
	if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
		return { at: m.index, line: m[0], value: raw.slice(1, -1).replace(/''/g, "'"), quoted: true, tail }
	}
	return { at: m.index, line: m[0], value: raw, quoted: false, tail }
}

/**
 * The description line with a new value. Quoted when plain YAML would misread
 * it: the directory is shared with Claude Code, which parses frontmatter as
 * real YAML.
 */
export function renderDescription(desc: DescriptionLine, value: string): string {
	const needsQuotes =
		desc.quoted ||
		value.includes(": ") ||
		value.includes(" #") ||
		value.endsWith(":") ||
		/^[-?:,[\]{}#&*!|>'"%@`\s]/.test(value)
	return `description: ${needsQuotes ? JSON.stringify(value) : value}${desc.tail}`
}

export interface IndexEntry {
	lineNo: number
	/** `- [` and anything before the title. */
	lead: string
	title: string
	/** `](file.md)` */
	link: string
	/** A spaced hyphen, en or em dash, ": " or nothing. */
	sep: string
	hook: string
}

export function findIndexEntry(lines: ReadonlyArray<string>, filename: string): IndexEntry | undefined {
	const link = `](${filename})`
	for (let lineNo = 0; lineNo < lines.length; lineNo++) {
		const line = lines[lineNo]
		const lead = /^\s*[-*]\s+\[/.exec(line)
		if (!lead) continue
		const end = line.indexOf(link, lead[0].length)
		if (end === -1) continue
		const rest = line.slice(end + link.length)
		const sep = /^(?:\s+[-\u2013\u2014]\s+|:\s+|\s*)/.exec(rest)?.[0] ?? ""
		return {
			lineNo,
			lead: lead[0],
			title: line.slice(lead[0].length, end),
			link,
			sep,
			hook: rest.slice(sep.length),
		}
	}
	return undefined
}

/**
 * Rewrite a memory's MEMORY.md line; `edit` returns the new line. Returns the
 * new index text, or undefined when it did not change; a memory without a line
 * is left to {@link syncMemoryIndex}.
 */
export function editIndexEntry(
	memoryDir: string,
	filename: string,
	edit: (entry: IndexEntry) => string,
): Promise<string | undefined> {
	return updateIndex(memoryDir, (index) => {
		const lines = index.split("\n")
		const entry = findIndexEntry(lines, filename)
		if (!entry) return index
		lines[entry.lineNo] = edit(entry)
		return lines.join("\n")
	})
}

/** Rewrite a memory's MEMORY.md hook (the text after the link). */
export async function editIndexHook(
	memoryDir: string,
	filename: string,
	edit: (hook: string) => string,
): Promise<void> {
	await editIndexEntry(
		memoryDir,
		filename,
		(entry) => entry.lead + entry.title + entry.link + (entry.sep || " - ") + edit(entry.hook),
	)
}

/** Give a memory's MEMORY.md line a new one-line hook. */
export function setIndexHook(memoryDir: string, filename: string, hook: string): Promise<void> {
	return editIndexHook(memoryDir, filename, () => oneLine(hook, 150))
}

/**
 * Replace a note read as `seen` with `next`, keeping its mtime (the drift check
 * reads the note's day from it). Writes nothing and returns false when the note
 * changed since it was read: an extraction, here or in another window, may have
 * appended to it meanwhile. A later run sees the new text.
 */
export async function replaceNoteKeepingAge(filePath: string, seen: string, next: string): Promise<boolean> {
	if ((await fs.readFile(filePath, "utf-8")) !== seen) return false
	const stat = await fs.stat(filePath)
	await writeFileAtomic(filePath, next)
	await fs.utimes(filePath, stat.atime, stat.mtime)
	return true
}

/** Overwrite a memory's body, keeping its frontmatter unless a new description is given. */
export async function rewriteMemoryBody(memory: MemoryHeader, body: string, description?: string): Promise<void> {
	const content = await fs.readFile(memory.filePath, "utf-8")
	const fence = /^---\s*\n[\s\S]*?\n---\s*\n?/.exec(content)
	let head = fence ? fence[0] : ""
	const desc = description ? readDescription(head) : undefined
	if (desc && description) {
		head =
			head.slice(0, desc.at) +
			renderDescription(desc, oneLine(description)) +
			head.slice(desc.at + desc.line.length)
	}
	await writeFileAtomic(memory.filePath, `${head}${head ? "\n" : ""}${body.trim()}\n`)
}
