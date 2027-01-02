/**
 * Relevant-memory surfacing: read selected memories, dedup, account for the
 * cumulative session byte budget.
 *
 * Ported from Claude Code's `utils/attachments.ts` memory pieces. The
 * Roo-side attachment format is a hidden user message wrapped in
 * `<system-reminder>` tags (the same envelope Roo uses for environment
 * details).
 *
 * CRITICAL INVARIANT — mark-after-filter ordering: `readMemoriesForSurfacing`
 * MUST NOT write to `readFileState`. The dedup write happens in
 * {@link filterDuplicateMemoryAttachments} AFTER the filter runs. An earlier
 * upstream version wrote during the prefetch, which made the filter see every
 * selected path as "already in context" and drop everything (self-referential
 * filter). The regression test in `surfacing.spec.ts` guards this ordering.
 */

import fs from "fs/promises"

import { escapeSystemReminderTags } from "../condense/escapeSystemReminder"
import { parseFrontmatter } from "./frontmatter"
import { memoryAge, memoryAgeDays, memoryFreshnessText } from "./memoryAge"
import { truncateUtf8AtLine } from "./memoryPrompt"
import { findTimeBoundClauses } from "./timeBoundClaims"

/** Per-file line cap when surfacing. */
export const MAX_MEMORY_LINES = 200
/** Per-file byte cap — keeps a single injection bounded (5 × 4KB = 20KB/turn). */
export const MAX_MEMORY_BYTES = 4096
/** Cumulative session cap — once hit, prefetching stops entirely. */
export const MAX_SESSION_BYTES = 60 * 1024

export interface RelevantMemory {
	/** Absolute path to the memory file. */
	path: string
	/** Truncated file content (frontmatter + body up to the caps). */
	content: string
	/** mtime in ms. */
	mtimeMs: number
	/** Pre-formatted header (staleness note + "Memory: <path>:" line). */
	header: string
	/** If truncated, the line count that was read; otherwise undefined. */
	limit?: number
}

/**
 * FileStateCache mirror — only the shape surfacing/dedup use. The real type
 * lives in the Task layer; we keep a structural copy to avoid importing the
 * whole Task module into this leaf.
 */
export interface FileStateEntry {
	content: string
	timestamp: number
	offset?: number
	limit?: number
}
export type FileStateCache = Map<string, FileStateEntry>

/** At most this many time-bound clauses are quoted in a header. */
const MAX_NOTED_CLAUSES = 3
/** Each quoted clause is cut to this many characters (plus "..."). */
const MAX_NOTED_CLAUSE_CHARS = 100

/**
 * A warning about the time-bound clauses ("VSIX rebuild owed", "fix/x STILL
 * unmerged") in a memory at least a day old, or "" when there are none. The
 * dream resolves the clauses it has evidence for; this is the second line of
 * defence for the rest. Only the description and the body are searched, not
 * the raw frontmatter.
 */
function timeBoundClauseNote(content: string, mtimeMs: number): string {
	if (memoryAgeDays(mtimeMs) < 1) return ""
	const { data, body } = parseFrontmatter(content)
	const clauses = findTimeBoundClauses(`${data.description ?? ""}\n${body}`).slice(0, MAX_NOTED_CLAUSES)
	if (clauses.length === 0) return ""
	const quoted = clauses.map((clause) => {
		const chars = Array.from(clause)
		const cut = chars.length > MAX_NOTED_CLAUSE_CHARS
		return `"${cut ? chars.slice(0, MAX_NOTED_CLAUSE_CHARS).join("").trimEnd() + "..." : clause}"`
	})
	return (
		`This memory also says things that were true only for a while: ${quoted.join("; ")}. ` +
		`Check each one (git log, the files, the current state) before you rely on it or repeat it as current.`
	)
}

/**
 * Build the per-memory header: the staleness caveat (for memories >1 day old),
 * the time-bound clause note when `content` is given (see
 * {@link timeBoundClauseNote}), plus a `Memory: <path>:` or
 * `Memory (saved <age>): <path>:` line.
 */
export function memoryHeader(filePath: string, mtimeMs: number, content?: string): string {
	const staleness = memoryFreshnessText(mtimeMs)
	const note = content === undefined ? "" : timeBoundClauseNote(content, mtimeMs)
	const pathLine = staleness ? `Memory: ${filePath}:` : `Memory (saved ${memoryAge(mtimeMs)}): ${filePath}:`
	return [staleness, note, pathLine].filter(Boolean).join("\n\n")
}

/**
 * Read and truncate a set of selected memory files for surfacing.
 *
 * This function is PURE with respect to `readFileState` — it intentionally
 * does NOT mutate the cache. Dedup marking is deferred to
 * {@link filterDuplicateMemoryAttachments} so the filter can see the pre-mark
 * state. Do not "optimize" by marking here.
 */
export async function readMemoriesForSurfacing(
	selected: ReadonlyArray<{ path: string; mtimeMs: number }>,
	signal?: AbortSignal,
): Promise<RelevantMemory[]> {
	const results = await Promise.all(
		selected.map(async ({ path: filePath, mtimeMs }): Promise<RelevantMemory | null> => {
			try {
				const content = await fs.readFile(filePath, { encoding: "utf-8", signal })
				const lines = content.split("\n")
				const truncatedByLines = lines.length > MAX_MEMORY_LINES
				let body = truncatedByLines ? lines.slice(0, MAX_MEMORY_LINES).join("\n") : content
				let limit: number | undefined
				if (truncatedByLines) limit = MAX_MEMORY_LINES
				const truncatedByBytes = Buffer.byteLength(body, "utf8") > MAX_MEMORY_BYTES
				if (truncatedByBytes) {
					body = truncateUtf8AtLine(body, MAX_MEMORY_BYTES)
					limit = limit ?? MAX_MEMORY_LINES
				}
				const truncated = truncatedByLines || truncatedByBytes
				if (truncated) {
					body =
						body +
						`\n\n> This memory file was truncated (over ${MAX_MEMORY_LINES} lines or ${MAX_MEMORY_BYTES} bytes). Use the read_file tool to view the complete file at: ${filePath}`
				}
				return {
					path: filePath,
					content: body,
					mtimeMs,
					header: memoryHeader(filePath, mtimeMs, content),
					limit,
				}
			} catch {
				return null
			}
		}),
	)
	return results.filter((r): r is RelevantMemory => r !== null)
}

/**
 * Walk the conversation messages and tally already-surfaced memories.
 *
 * `MAX_SESSION_BYTES` is the cumulative throttle: once a session has surfaced
 * ~60KB of memory, prefetching stops (the most-relevant memories are already
 * in context). Scanning messages (rather than tracking in a side table) means
 * compaction naturally resets the counter — old attachments are gone, so
 * re-surfacing is valid.
 *
 * @param messages The conversation messages, each optionally carrying a
 *   `memories` array (the Roo-side attachment shape).
 */
export function collectSurfacedMemories(
	messages: ReadonlyArray<{ type: string; attachment?: { type: string; memories?: RelevantMemory[] } }>,
): { paths: Set<string>; totalBytes: number } {
	const paths = new Set<string>()
	let totalBytes = 0
	for (const m of messages) {
		if (m.type === "attachment" && m.attachment?.type === "relevant_memories") {
			for (const mem of m.attachment.memories ?? []) {
				paths.add(mem.path)
				totalBytes += Buffer.byteLength(mem.content, "utf8")
			}
		}
	}
	return { paths, totalBytes }
}

/**
 * Filter prefetched memory attachments to exclude memories the model already
 * has in context via read_file/write_to_file/edit_file (any iteration this
 * turn) or a previous turn's memory surfacing — both tracked in the cumulative
 * `readFileState`.
 *
 * The mark-after-filter ordering is load-bearing: the write to `readFileState`
 * happens AFTER the filter, never during `readMemoriesForSurfacing`. Writing
 * during the prefetch would make the filter see every selected path as
 * "already in context" and drop them all (self-referential filter).
 */
export function filterDuplicateMemoryAttachments(
	memories: RelevantMemory[],
	readFileState: FileStateCache,
): RelevantMemory[] {
	const filtered = memories.filter((m) => !readFileState.has(m.path))
	for (const m of filtered) {
		readFileState.set(m.path, { content: m.content, timestamp: m.mtimeMs, offset: undefined, limit: m.limit })
	}
	return filtered
}

/**
 * Wrap a surfaced memory as a hidden `<system-reminder>` user message text,
 * matching Roo's environment-details envelope so the model treats it as
 * injected context rather than a user instruction.
 */
export function wrapMemoryAsSystemReminder(memory: RelevantMemory): string {
	return `<system-reminder>\n${escapeSystemReminderTags(memory.header)}\n\n${escapeSystemReminderTags(memory.content)}\n</system-reminder>`
}
