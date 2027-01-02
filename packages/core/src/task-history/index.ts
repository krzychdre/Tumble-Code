import { readFileSync } from "fs"
import * as fs from "fs/promises"
import * as path from "path"

import type { HistoryItem } from "@tumble-code/types"

import { safeJsonParse } from "../message-utils/safeJsonParse.js"

const HISTORY_ITEM_FILENAME = "history_item.json"
const HISTORY_INDEX_FILENAME = "_index.json"
const SAFE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * Whether `taskId` is safe to use as a task / session / handoff directory or
 * file name: ASCII letters, digits, `.`, `_`, and `-`, not starting with a
 * dot or underscore, rejecting `.`, `..`, path separators, and values over
 * 128 characters.
 */
export function isSafeTaskId(taskId: unknown): taskId is string {
	return typeof taskId === "string" && SAFE_TASK_ID_RE.test(taskId)
}

export interface TaskSessionEntry {
	id: string
	task: string
	ts: number
	workspace?: string
	mode?: string
	status?: HistoryItem["status"]
}

interface ApiConversationEntryMeta {
	isSummary?: boolean
	condenseId?: string
	condenseParent?: string
	truncationId?: string
	truncationParent?: string
	isTruncationMarker?: boolean
}

export type ApiConversationHistoryReadResult<T = unknown> =
	| { ok: true; messages: T[] }
	| {
			ok: false
			reason: "missing" | "read-error" | "invalid-json" | "not-array"
			valueType?: string
			error?: unknown
	  }

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null
}

function isErrnoCode(error: unknown, code: string): boolean {
	return isRecord(error) && error.code === code
}

/**
 * Extract `customStoragePath` from a parsed `~/.roo/settings.json` object.
 * Prefers `vscode.settings.customStoragePath` and falls back to top-level
 * `customStoragePath`, returning a trimmed non-empty string or `undefined`.
 */
export function extractRooCustomStoragePath(settings: unknown): string | undefined {
	if (!isRecord(settings)) {
		return undefined
	}

	const vscode = settings.vscode
	const vscodeSettings = isRecord(vscode) ? vscode.settings : undefined
	const nested = isRecord(vscodeSettings) ? vscodeSettings.customStoragePath : undefined
	if (typeof nested === "string" && nested.trim()) {
		return nested.trim()
	}

	const topLevel = settings.customStoragePath
	if (typeof topLevel === "string" && topLevel.trim()) {
		return topLevel.trim()
	}

	return undefined
}

/**
 * Best-effort synchronous read of `customStoragePath` from `~/.roo/settings.json`.
 */
export function readRooCustomStoragePathSync(settingsFile: string): string | undefined {
	let raw: string

	try {
		raw = readFileSync(settingsFile, "utf8")
	} catch {
		return undefined
	}

	return extractRooCustomStoragePath(safeJsonParse<unknown>(raw, undefined, false))
}

/**
 * Read and validate an `api_conversation_history.json` file without throwing.
 * Distinguishes missing files (`ENOENT`), read errors, invalid JSON, and
 * non-array payloads.
 */
export async function readApiConversationHistory<T = unknown>(
	filePath: string,
): Promise<ApiConversationHistoryReadResult<T>> {
	let raw: string

	try {
		raw = await fs.readFile(filePath, "utf8")
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) {
			return { ok: false, reason: "missing", error }
		}
		return { ok: false, reason: "read-error", error }
	}

	let parsed: unknown

	try {
		parsed = JSON.parse(raw)
	} catch (error) {
		return { ok: false, reason: "invalid-json", error }
	}

	if (!Array.isArray(parsed)) {
		return { ok: false, reason: "not-array", valueType: typeof parsed }
	}

	return { ok: true, messages: parsed as T[] }
}

/**
 * Filter an `api_conversation_history.json` message array down to the visible
 * transcript: drops non-object entries, truncation markers, and messages whose
 * `condenseParent` or `truncationParent` points to a summary/marker present in
 * the same history. Orphan parent references are kept.
 */
export function filterVisibleApiConversationMessages<T extends ApiConversationEntryMeta>(entries: T[]): T[] {
	const presentCondenseIds = new Set<string>()
	const presentTruncationIds = new Set<string>()

	for (const entry of entries) {
		if (!isRecord(entry)) {
			continue
		}

		if (entry.isSummary && typeof entry.condenseId === "string" && entry.condenseId) {
			presentCondenseIds.add(entry.condenseId)
		}

		if (entry.isTruncationMarker && typeof entry.truncationId === "string" && entry.truncationId) {
			presentTruncationIds.add(entry.truncationId)
		}
	}

	const visible: T[] = []

	for (const entry of entries) {
		if (!isRecord(entry)) {
			continue
		}

		if (entry.isTruncationMarker) {
			continue
		}

		if (typeof entry.condenseParent === "string" && presentCondenseIds.has(entry.condenseParent)) {
			continue
		}

		if (typeof entry.truncationParent === "string" && presentTruncationIds.has(entry.truncationParent)) {
			continue
		}

		visible.push(entry)
	}

	return visible
}

function extractSessionEntry(value: unknown): TaskSessionEntry | undefined {
	if (!isRecord(value)) {
		return undefined
	}

	const id = value.id
	const task = value.task
	const ts = value.ts
	const workspace = value.workspace
	const mode = value.mode
	const status = value.status

	if (!isSafeTaskId(id) || typeof task !== "string" || typeof ts !== "number") {
		return undefined
	}

	return {
		id,
		task,
		ts,
		workspace: typeof workspace === "string" ? workspace : undefined,
		mode: typeof mode === "string" ? mode : undefined,
		status: status === "active" || status === "completed" || status === "delegated" ? status : undefined,
	}
}

async function readJsonFile(filePath: string): Promise<unknown | undefined> {
	let raw: string

	try {
		raw = await fs.readFile(filePath, "utf8")
	} catch {
		return undefined
	}

	// A corrupt index or history item is skipped quietly; the caller falls back.
	return safeJsonParse<unknown>(raw, undefined, false)
}

export async function readTaskSessionsFromStoragePath(storageBasePath: string): Promise<TaskSessionEntry[]> {
	const tasksDir = path.join(storageBasePath, "tasks")
	const sessionsById = new Map<string, TaskSessionEntry>()

	const historyIndex = await readJsonFile(path.join(tasksDir, HISTORY_INDEX_FILENAME))
	const indexEntries = isRecord(historyIndex) && Array.isArray(historyIndex.entries) ? historyIndex.entries : []

	for (const entry of indexEntries) {
		const session = extractSessionEntry(entry)
		if (session) {
			sessionsById.set(session.id, session)
		}
	}

	let taskDirs: string[] = []
	let didReadTasksDir = false

	try {
		const entries = await fs.readdir(tasksDir, { withFileTypes: true })
		didReadTasksDir = true
		taskDirs = entries.filter((entry) => entry.isDirectory() && isSafeTaskId(entry.name)).map((entry) => entry.name)
	} catch {
		// No tasks directory; return index-derived entries only.
	}

	for (const taskId of taskDirs) {
		if (sessionsById.has(taskId)) {
			continue
		}

		const historyItem = await readJsonFile(path.join(tasksDir, taskId, HISTORY_ITEM_FILENAME))
		const session = extractSessionEntry(historyItem)

		if (session) {
			sessionsById.set(session.id, session)
		}
	}

	if (didReadTasksDir) {
		const onDiskIds = new Set(taskDirs)
		for (const sessionId of sessionsById.keys()) {
			if (!onDiskIds.has(sessionId)) {
				sessionsById.delete(sessionId)
			}
		}
	}

	return Array.from(sessionsById.values()).sort((a, b) => b.ts - a.ts)
}
