import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { antigravityDir, samePath } from "../locate.js"
import { parseLine, readHeadLines, readTailLines, streamJsonl } from "../jsonl.js"
import { oneLine } from "../normalize.js"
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

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/
const ADDITIONAL_META_RE = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g
const SETTINGS_CHANGE_RE = /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g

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
		const summary = summarizeTranscript(transcriptFile, entry.name)
		if (!summary) {
			continue
		}
		if (options.cwd && !samePath(summary.cwd, options.cwd)) {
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
}

function summarizeTranscript(file: string, id: string): SessionSummary | undefined {
	const stat = safeStat(file)
	if (!stat || stat.size === 0) {
		return undefined
	}

	const head = readHeadLines(file).map((line) => parseLine<TranscriptStep>(line))
	const tail = readTailLines(file).map((line) => parseLine<TranscriptStep>(line))

	let createdAt: number | undefined
	let firstPrompt = ""
	for (const step of head) {
		if (!step) {
			continue
		}
		createdAt ??= parseTimestamp(step.created_at)
		if (!firstPrompt && step.type === "USER_INPUT" && step.content) {
			firstPrompt = cleanUserInput(step.content)
		}
	}

	let updatedAt: number | undefined
	let model: string | undefined
	for (const step of tail) {
		if (!step) {
			continue
		}
		updatedAt = parseTimestamp(step.created_at) ?? updatedAt
		model = step.model ?? model
	}

	return {
		agent: "antigravity",
		id,
		title: oneLine(firstPrompt, 100) || `Session ${id.slice(0, 8)}`,
		createdAt: createdAt ?? (stat.birthtimeMs || stat.mtimeMs),
		updatedAt: updatedAt ?? stat.mtimeMs,
		path: file,
		sizeBytes: stat.size,
		model,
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

function cleanUserInput(content: string): string {
	const match = USER_REQUEST_RE.exec(content)
	if (match?.[1]) {
		return match[1].trim()
	}
	return content.replace(ADDITIONAL_META_RE, "").replace(SETTINGS_CHANGE_RE, "").trim()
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
