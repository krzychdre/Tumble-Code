import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { stripOneTag } from "../briefing.js"
import { canonicalPath, antigravityDir, samePath } from "../locate.js"
import { parseLine, readHeadLines, readTailLines, streamJsonl } from "../jsonl.js"
import { oneLine } from "../normalize.js"
import { extractTagContents } from "../tools.js"
import type {
	InterchangeBlock,
	InterchangeMessage,
	ListOptions,
	ReadOptions,
	Session,
	SessionSummary,
} from "../types.js"

/**
 * Reader for Antigravity's local session store (`~/.gemini/antigravity`).
 *
 * Metadata lives in `conversation_summaries.db` (SQLite), while full step logs
 * live in `brain/<conversationId>/.system_generated/logs/transcript.jsonl`.
 * When SQLite is unavailable or the DB is absent, listing falls back to
 * scanning `brain/<id>/.system_generated/logs/transcript.jsonl` directly.
 */

export interface AntigravityStoreOptions {
	/** Override `~/.gemini/antigravity`. Used by tests and custom setups. */
	antigravityDir?: string
}

interface SummaryRow {
	conversation_id: string
	title?: string
	preview?: string
	step_count?: number
	last_modified_time?: string
	workspace_uris?: string
	status?: string
	agent_name?: string
	parent_conversation_id?: string
	non_top_level?: number | boolean
}

interface TranscriptStep {
	step_index?: number
	source?: string
	type?: string
	status?: string
	exit_code?: number
	created_at?: string
	content?: string
	response?: string
	thinking?: string
	model?: string
	cwd?: string
	workspace?: string
	workspace_path?: string
	workspace_uris?: string | string[]
	tool_calls?: Array<{
		id?: string
		name?: string
		arguments?: unknown
		args?: unknown
	}>
}

interface SqliteDatabase {
	prepare(sql: string): {
		all(...params: unknown[]): unknown[]
		get(...params: unknown[]): unknown
	}
	close(): void
}

type DatabaseSyncCtor = new (location: string, options?: { readOnly?: boolean }) => SqliteDatabase

let cachedSqliteCtor: DatabaseSyncCtor | null | undefined

function loadDatabaseSync(): DatabaseSyncCtor | null {
	if (cachedSqliteCtor !== undefined) {
		return cachedSqliteCtor
	}

	try {
		const req = createRequire(import.meta.url)
		const mod = req("node:sqlite") as { DatabaseSync?: DatabaseSyncCtor }
		cachedSqliteCtor = mod.DatabaseSync ?? null
	} catch {
		cachedSqliteCtor = null
	}

	return cachedSqliteCtor
}

function resolveBaseDir(options?: AntigravityStoreOptions): string {
	return options?.antigravityDir ?? antigravityDir()
}

export function findAntigravityTranscriptFile(id: string, options?: AntigravityStoreOptions): string | undefined {
	if (!/^[A-Za-z0-9._-]+$/.test(id)) {
		return undefined
	}

	const file = path.join(resolveBaseDir(options), "brain", id, ".system_generated", "logs", "transcript.jsonl")
	return fs.existsSync(file) ? file : undefined
}

export function listAntigravitySessions(options: ListOptions & AntigravityStoreOptions = {}): SessionSummary[] {
	const baseDir = resolveBaseDir(options)
	const summaries = listFromSqlite(baseDir, options) ?? listFromBrainDirs(baseDir, options)

	summaries.sort((a, b) => b.updatedAt - a.updatedAt)

	return options.limit ? summaries.slice(0, options.limit) : summaries
}

export async function readAntigravitySession(
	id: string,
	options: ReadOptions & AntigravityStoreOptions = {},
): Promise<Session | undefined> {
	if (!/^[A-Za-z0-9._-]+$/.test(id)) {
		return undefined
	}

	const baseDir = resolveBaseDir(options)
	const transcriptFile = findAntigravityTranscriptFile(id, options)
	const summary =
		readSummaryFromSqlite(baseDir, id) ?? (transcriptFile ? summarizeTranscript(transcriptFile, id) : undefined)

	if (!summary) {
		return undefined
	}

	const messages: InterchangeMessage[] = []
	let lastModel = summary.model

	if (transcriptFile) {
		await streamJsonl<TranscriptStep>(transcriptFile, (step) => {
			const message = toMessage(step)
			if (!message) {
				return
			}
			if (message.model) {
				lastModel = message.model
			}
			messages.push(message)
		})
	}

	const firstTs = messages.find((m) => m.ts !== undefined)?.ts
	const lastTs = [...messages].reverse().find((m) => m.ts !== undefined)?.ts

	return {
		...summary,
		model: lastModel,
		createdAt: firstTs ?? summary.createdAt,
		updatedAt: lastTs ?? summary.updatedAt,
		messageCount: messages.length,
		messages,
	}
}

function listFromSqlite(baseDir: string, options: ListOptions): SessionSummary[] | undefined {
	const dbPath = path.join(baseDir, "conversation_summaries.db")
	if (!fs.existsSync(dbPath)) {
		return undefined
	}

	const DatabaseSync = loadDatabaseSync()
	if (!DatabaseSync) {
		return undefined
	}

	let db: SqliteDatabase | undefined
	try {
		db = new DatabaseSync(dbPath, { readOnly: true })
		const rows = db
			.prepare(
				`SELECT conversation_id, title, preview, step_count, last_modified_time,
				        workspace_uris, status, agent_name, parent_conversation_id, non_top_level
				 FROM conversation_summaries
				 WHERE non_top_level = 0 AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
				 ORDER BY last_modified_time DESC`,
			)
			.all() as SummaryRow[]

		const summaries: SessionSummary[] = []
		for (const row of rows) {
			const summary = rowToSummary(baseDir, row, options.cwd)
			if (!summary) {
				continue
			}
			if (options.since && summary.updatedAt < options.since) {
				continue
			}
			if (options.query && !summary.title.toLowerCase().includes(options.query.toLowerCase())) {
				continue
			}
			summaries.push(summary)
		}
		return summaries
	} catch {
		return undefined
	} finally {
		try {
			db?.close()
		} catch {
			// Ignore close errors on read-only handles.
		}
	}
}

function readSummaryFromSqlite(baseDir: string, id: string): SessionSummary | undefined {
	const dbPath = path.join(baseDir, "conversation_summaries.db")
	if (!fs.existsSync(dbPath)) {
		return undefined
	}

	const DatabaseSync = loadDatabaseSync()
	if (!DatabaseSync) {
		return undefined
	}

	let db: SqliteDatabase | undefined
	try {
		db = new DatabaseSync(dbPath, { readOnly: true })
		const row = db
			.prepare(
				`SELECT conversation_id, title, preview, step_count, last_modified_time,
				        workspace_uris, status, agent_name, parent_conversation_id, non_top_level
				 FROM conversation_summaries
				 WHERE conversation_id = ?`,
			)
			.get(id) as SummaryRow | undefined
		return row ? rowToSummary(baseDir, row) : undefined
	} catch {
		return undefined
	} finally {
		try {
			db?.close()
		} catch {
			// Ignore close errors.
		}
	}
}

function rowToSummary(baseDir: string, row: SummaryRow, filterCwd?: string): SessionSummary | undefined {
	const id = row.conversation_id
	if (!id) {
		return undefined
	}

	const workspaces = parseWorkspaceUris(row.workspace_uris)
	let matchedCwd = workspaces[0]

	if (filterCwd) {
		const hit = workspaces.find((ws) => samePath(ws, filterCwd))
		if (!hit) {
			return undefined
		}
		matchedCwd = hit
	}

	const transcriptPath = path.join(baseDir, "brain", id, ".system_generated", "logs", "transcript.jsonl")
	const hasTranscript = fs.existsSync(transcriptPath)
	const sessionPath = hasTranscript ? transcriptPath : path.join(baseDir, "brain", id)
	const stat = safeStat(sessionPath)
	const updatedAt = parseTimestamp(row.last_modified_time) ?? stat?.mtimeMs ?? 0
	const createdAt = stat?.birthtimeMs || updatedAt
	const title = row.title?.trim() || oneLine(row.preview?.trim() || "", 100) || `Session ${id.slice(0, 8)}`
	const status = (row.status ?? "").replace(/^CASCADE_RUN_STATUS_/, "").toLowerCase() || undefined

	return {
		agent: "antigravity",
		id,
		title,
		cwd: matchedCwd,
		cwds: workspaces.length > 0 ? workspaces : undefined,
		createdAt,
		updatedAt,
		path: sessionPath,
		sizeBytes: hasTranscript ? stat?.size : undefined,
		mode: row.agent_name?.trim() || undefined,
		status,
		parentId: row.parent_conversation_id?.trim() || undefined,
	}
}

function listFromBrainDirs(baseDir: string, options: ListOptions): SessionSummary[] {
	const brainDir = path.join(baseDir, "brain")
	let entries: fs.Dirent[]
	try {
		entries = fs.readdirSync(brainDir, { withFileTypes: true })
	} catch {
		return []
	}

	const summaries: SessionSummary[] = []
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue
		}
		const transcriptFile = path.join(brainDir, entry.name, ".system_generated", "logs", "transcript.jsonl")
		if (!fs.existsSync(transcriptFile)) {
			continue
		}
		const result = summarizeTranscriptWithSource(transcriptFile, entry.name)
		if (!result) {
			continue
		}
		const { summary, hasExplicitWorkspace } = result
		if (options.cwd) {
			const exactHit = (summary.cwds ?? (summary.cwd ? [summary.cwd] : [])).find((ws) =>
				samePath(ws, options.cwd),
			)
			if (exactHit) {
				summary.cwd = exactHit
			} else if (
				!hasExplicitWorkspace &&
				(summary.cwds ?? (summary.cwd ? [summary.cwd] : [])).some((ws) => isPathInside(ws, options.cwd!))
			) {
				summary.cwd = options.cwd
			} else {
				continue
			}
		}
		if (options.since && summary.updatedAt < options.since) {
			continue
		}
		if (options.query && !summary.title.toLowerCase().includes(options.query.toLowerCase())) {
			continue
		}
		summaries.push(summary)
	}
	return summaries
}

function summarizeTranscript(file: string, id: string): SessionSummary | undefined {
	return summarizeTranscriptWithSource(file, id)?.summary
}

function summarizeTranscriptWithSource(
	file: string,
	id: string,
): { summary: SessionSummary; hasExplicitWorkspace: boolean } | undefined {
	const stat = safeStat(file)
	if (!stat || stat.size === 0) {
		return undefined
	}

	const head = readHeadLines(file).map((line) => parseLine<TranscriptStep>(line))
	const tail = readTailLines(file).map((line) => parseLine<TranscriptStep>(line))

	let createdAt: number | undefined
	let firstPrompt = ""
	const explicitWorkspaces: string[] = []
	const toolDirs: string[] = []

	for (const step of head) {
		if (!step) {
			continue
		}
		createdAt ??= parseTimestamp(step.created_at)
		if (!firstPrompt && step.type === "USER_INPUT" && step.content) {
			firstPrompt = cleanUserInput(step.content)
		}
		collectWorkspacesFromStep(step, explicitWorkspaces, toolDirs)
	}

	let updatedAt: number | undefined
	let model: string | undefined
	for (const step of tail) {
		if (!step) {
			continue
		}
		updatedAt = parseTimestamp(step.created_at) ?? updatedAt
		model = step.model ?? model
		collectWorkspacesFromStep(step, explicitWorkspaces, toolDirs)
	}

	const hasExplicitWorkspace = explicitWorkspaces.length > 0
	let cwd: string | undefined
	let cwds: string[] | undefined

	if (hasExplicitWorkspace) {
		cwd = explicitWorkspaces[0]
		cwds = explicitWorkspaces
	} else if (toolDirs.length > 0) {
		const common = commonDir(toolDirs)
		cwd = common ?? toolDirs[0]
		const combined: string[] = []
		addUniquePath(combined, cwd)
		for (const dir of toolDirs) {
			addUniquePath(combined, dir)
		}
		cwds = combined
	}

	return {
		hasExplicitWorkspace,
		summary: {
			agent: "antigravity",
			id,
			title: oneLine(firstPrompt, 100) || `Session ${id.slice(0, 8)}`,
			cwd,
			cwds,
			createdAt: createdAt ?? (stat.birthtimeMs || stat.mtimeMs),
			updatedAt: updatedAt ?? stat.mtimeMs,
			path: file,
			sizeBytes: stat.size,
			model,
		},
	}
}

function toMessage(step: TranscriptStep): InterchangeMessage | undefined {
	const ts = parseTimestamp(step.created_at)

	if (step.type === "USER_INPUT") {
		const text = cleanUserInput(step.content ?? "")
		if (!text) {
			return undefined
		}
		return { role: "user", ts, blocks: [{ type: "text", text }] }
	}

	if (step.type === "PLANNER_RESPONSE") {
		const blocks: InterchangeBlock[] = []
		const thinking = step.thinking?.trim()
		if (thinking) {
			blocks.push({ type: "thinking", text: thinking })
		}

		const response = (step.response ?? step.content ?? "").trim()
		if (response) {
			blocks.push({ type: "text", text: response })
		}

		if (Array.isArray(step.tool_calls)) {
			for (const call of step.tool_calls) {
				if (!call?.name) {
					continue
				}
				blocks.push({
					type: "tool_use",
					id: call.id,
					name: call.name,
					input: parseToolArgs(call.arguments ?? call.args),
				})
			}
		}

		if (blocks.length === 0) {
			return undefined
		}

		return { role: "assistant", ts, model: step.model, blocks }
	}

	if (step.type === "GENERIC") {
		const text = (step.content ?? "").trim()
		if (!text) {
			return undefined
		}
		return {
			role: "user",
			ts,
			blocks: [
				{ type: "tool_result", text, isError: typeof step.exit_code === "number" && step.exit_code !== 0 },
			],
		}
	}

	return undefined
}

function parseToolArgs(raw: unknown): unknown {
	let parsed = raw
	if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw)
		} catch {
			return { raw }
		}
	}
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const normalized: Record<string, unknown> = {}
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			normalized[key] = typeof value === "string" ? unquoteWrappedString(value) : value
		}
		return normalized
	}
	return parsed ?? {}
}

function unquoteWrappedString(value: string): string {
	const trimmed = value.trim()
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			const inner = JSON.parse(trimmed)
			if (typeof inner === "string") {
				return inner
			}
		} catch {
			// Leave as-is if not valid JSON string.
		}
	}
	return value
}

export function cleanUserInput(content: string): string {
	const userRequest = extractTagContents(content, "<USER_REQUEST>", "</USER_REQUEST>")[0]
	if (userRequest) {
		return userRequest
	}
	return stripOneTag(
		stripOneTag(content, "<ADDITIONAL_METADATA>", "</ADDITIONAL_METADATA>"),
		"<USER_SETTINGS_CHANGE>",
		"</USER_SETTINGS_CHANGE>",
	).trim()
}

const TOOL_DIR_KEYS = [
	"Cwd",
	"cwd",
	"workspace",
	"Workspace",
	"TargetDirectory",
	"DirectoryPath",
	"SearchPath",
] as const
const TOOL_FILE_KEYS = ["Path", "path", "TargetFile", "file_path", "filePath", "notebook_path"] as const
const METADATA_KV_RE = /^\s*(?:Command Working Directory|Working Directory|Workspace|cwd)\s*[:=]\s*(.+?)\s*$/i
const METADATA_BULLET_RE = /^\s*[-*]\s+(.+?)\s*$/
const FILE_URI_RE = /file:\/\/[^\s"'`<>]+/g

function collectWorkspacesFromStep(step: TranscriptStep, explicit: string[], toolDirs: string[]): void {
	for (const direct of [step.cwd, step.workspace, step.workspace_path]) {
		addUniquePath(explicit, direct)
	}
	if (step.workspace_uris) {
		const raw = Array.isArray(step.workspace_uris) ? JSON.stringify(step.workspace_uris) : step.workspace_uris
		for (const ws of parseWorkspaceUris(raw)) {
			addUniquePath(explicit, ws)
		}
	}

	if (step.content && step.content.includes("<ADDITIONAL_METADATA>")) {
		for (const metaBlock of extractTagContents(step.content, "<ADDITIONAL_METADATA>", "</ADDITIONAL_METADATA>")) {
			let inActiveWorkspaces = false
			for (const line of metaBlock.split(/\r?\n/)) {
				if (/^\s*Active Workspaces\s*:?\s*$/i.test(line)) {
					inActiveWorkspaces = true
					continue
				}
				if (inActiveWorkspaces) {
					const bullet = METADATA_BULLET_RE.exec(line)
					if (bullet?.[1]) {
						addUniquePath(explicit, stripSurroundingQuotes(bullet[1]))
						continue
					}
					if (!line.trim() || /:\s*$/.test(line)) {
						inActiveWorkspaces = false
					}
				}
				const kv = METADATA_KV_RE.exec(line)
				if (kv?.[1]) {
					addUniquePath(explicit, stripSurroundingQuotes(kv[1]))
				}
				for (const match of line.matchAll(FILE_URI_RE)) {
					addUniquePath(explicit, match[0])
				}
			}
		}
	}

	if (Array.isArray(step.tool_calls)) {
		for (const call of step.tool_calls) {
			const parsed = parseToolArgs(call?.arguments ?? call?.args)
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				continue
			}
			const params = parsed as Record<string, unknown>
			for (const key of TOOL_DIR_KEYS) {
				const value = params[key]
				if (typeof value === "string") {
					addUniquePath(explicit, value)
				}
			}
			for (const key of TOOL_FILE_KEYS) {
				const value = params[key]
				if (typeof value === "string") {
					const normalized = normalizeWorkspaceCandidate(value.trim())
					if (normalized) {
						addUniquePath(toolDirs, path.dirname(normalized))
					}
				}
			}
		}
	}
}

function stripSurroundingQuotes(value: string): string {
	return value.trim().replace(/^[`'"]+|[`'"]+$/g, "")
}

function normalizeWorkspaceCandidate(raw: string): string | undefined {
	if (raw.startsWith("file://")) {
		try {
			return fileURLToPath(raw)
		} catch {
			return undefined
		}
	}
	return path.isAbsolute(raw) ? raw : undefined
}

function addUniquePath(list: string[], candidate: string | undefined): void {
	if (!candidate) {
		return
	}
	const normalized = normalizeWorkspaceCandidate(candidate.trim())
	if (!normalized) {
		return
	}
	if (!list.some((existing) => samePath(existing, normalized))) {
		list.push(normalized)
	}
}

function commonDir(dirs: string[]): string | undefined {
	if (dirs.length === 0) {
		return undefined
	}
	const parts = dirs.map((dir) => path.resolve(dir).split(path.sep))
	const first = parts[0]!
	let sharedLen = 0
	while (sharedLen < first.length && parts.every((p) => p[sharedLen] === first[sharedLen])) {
		sharedLen++
	}
	if (sharedLen <= 1) {
		return undefined
	}
	return first.slice(0, sharedLen).join(path.sep) || path.sep
}

function isPathInside(candidate: string, parent: string): boolean {
	const c = canonicalPath(candidate)
	const p = canonicalPath(parent)
	if (c === p) {
		return true
	}
	const prefix = p.endsWith(path.sep) ? p : p + path.sep
	return c.startsWith(prefix)
}

function parseWorkspaceUris(raw: string | undefined): string[] {
	if (!raw) {
		return []
	}

	let uris: unknown
	try {
		uris = JSON.parse(raw)
	} catch {
		uris = [raw]
	}

	const uriList: unknown[] = Array.isArray(uris) ? uris : [String(uris)]

	const paths: string[] = []
	for (const entry of uriList) {
		if (typeof entry !== "string" || !entry.trim()) {
			continue
		}
		if (entry.startsWith("file://")) {
			try {
				paths.push(fileURLToPath(entry))
			} catch {
				paths.push(entry)
			}
		} else {
			paths.push(entry)
		}
	}
	return paths
}

function parseTimestamp(value: string | undefined): number | undefined {
	if (!value) {
		return undefined
	}
	// Normalize Go-style timestamps like "2026-12-25 12:15:17.346529047+00:00"
	const normalized = value
		.trim()
		.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/, "$1T$2")
		.replace(/(\.\d{3})\d+/, "$1")
	const ms = Date.parse(normalized)
	return Number.isNaN(ms) ? undefined : ms
}

function safeStat(file: string): fs.Stats | undefined {
	try {
		return fs.statSync(file)
	} catch {
		return undefined
	}
}
