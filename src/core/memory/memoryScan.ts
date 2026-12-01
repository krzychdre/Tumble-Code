/**
 * Memory directory scan — enumerate topic files with frontmatter + mtime.
 *
 * Ported from Claude Code's `memdir/memoryScan.ts`. Uses `fs.readdir({
 * recursive: true })` (Node 18.17+) and a bounded frontmatter read (first 30
 * lines). {@link scanMemoryFiles} caps the result at `MAX_MEMORY_FILES` (most
 * recent first) for the prompts; the dream reads every note.
 */

import fs from "fs/promises"
import { basename, join } from "path"

import { type MemoryType, parseMemoryType } from "./memoryTypes"
import { parseFrontmatter } from "./frontmatter"

export interface MemoryHeader {
	/** Path relative to the memory dir (e.g. "user_role.md"). */
	filename: string
	/** Absolute path to the file. */
	filePath: string
	/** Last-modified time in ms. */
	mtimeMs: number
	/** Frontmatter `description`, or null if absent. */
	description: string | null
	/** Frontmatter `type` narrowed to the 4-type union, or undefined. */
	type: MemoryType | undefined
}

const MAX_MEMORY_FILES = 200
const FRONTMATTER_MAX_LINES = 30

/**
 * Read the first `maxLines` lines of a file (UTF-8) plus its mtime.
 *
 * A simple `readFile` + slice is fine for memory files (they're small). The
 * upstream `readFileInRange` streaming path only matters for multi-GB files,
 * which memory topic files never are.
 */
async function readHeadAndMtime(
	filePath: string,
	maxLines: number,
	signal?: AbortSignal,
): Promise<{ content: string; mtimeMs: number }> {
	const [data, stat] = await Promise.all([fs.readFile(filePath, { encoding: "utf-8", signal }), fs.stat(filePath)])
	const lines = data.split("\n", maxLines)
	const content = lines.length > maxLines ? lines.slice(0, maxLines).join("\n") : data
	return { content, mtimeMs: stat.mtimeMs }
}

/** Whether `e` is the error code of a file system call. */
function hasCode(e: unknown, ...codes: string[]): boolean {
	return codes.includes((e as NodeJS.ErrnoException).code ?? "")
}

/**
 * Scan the memory directory for topic `.md` files (skipping `MEMORY.md`),
 * parse frontmatter, and return every header sorted by mtime descending.
 *
 * A missing directory has no notes. Every other error rejects: the dream
 * repairs MEMORY.md from this list, so a list cut short by a failed read
 * would drop the index lines of notes that are still there.
 */
export async function scanAllMemoryFiles(memoryDir: string, signal?: AbortSignal): Promise<MemoryHeader[]> {
	let entries: string[]
	try {
		entries = await fs.readdir(memoryDir, { recursive: true })
	} catch (e) {
		if (hasCode(e, "ENOENT")) return []
		throw e
	}
	// Dot directories (the writers' `.archive/`) hold retired memories.
	const mdFiles = entries.filter(
		(f) =>
			f.endsWith(".md") && basename(f) !== "MEMORY.md" && !f.split(/[\\/]/).some((part) => part.startsWith(".")),
	)

	const headers = await Promise.all(
		mdFiles.map(async (relativePath): Promise<MemoryHeader | undefined> => {
			const filePath = join(memoryDir, relativePath)
			let read: { content: string; mtimeMs: number }
			try {
				read = await readHeadAndMtime(filePath, FRONTMATTER_MAX_LINES, signal)
			} catch (e) {
				// Archived since the listing, or a directory named `*.md`: not a note.
				if (hasCode(e, "ENOENT", "EISDIR")) return undefined
				throw e
			}
			const { data } = parseFrontmatter(read.content, filePath)
			return {
				filename: relativePath,
				filePath,
				mtimeMs: read.mtimeMs,
				description: data.description ?? null,
				type: parseMemoryType(data.type),
			}
		}),
	)

	return headers.filter((h): h is MemoryHeader => h !== undefined).sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** The `MAX_MEMORY_FILES` most recent headers, the manifest the recall and extraction prompts show. */
export async function scanMemoryFiles(memoryDir: string, signal?: AbortSignal): Promise<MemoryHeader[]> {
	return (await scanAllMemoryFiles(memoryDir, signal)).slice(0, MAX_MEMORY_FILES)
}

/** Format a list of headers as a manifest line list for the ranker prompt. */
export function formatMemoryManifest(memories: MemoryHeader[]): string {
	return memories
		.map((m) => {
			const tag = m.type ? `[${m.type}] ` : ""
			const ts = new Date(m.mtimeMs).toISOString()
			return m.description ? `- ${tag}${m.filename} (${ts}): ${m.description}` : `- ${tag}${m.filename} (${ts})`
		})
		.join("\n")
}
