import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

/**
 * Fixture builders that write the two stores exactly as the real tools do —
 * same file names, same record shapes — so a reader test fails when the reader
 * drifts, not when a hand-written mock does.
 */

export function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `agent-interchange-${prefix}-`))
}

export interface ClaudeSessionSpec {
	id: string
	cwd: string
	gitBranch?: string
	aiTitle?: string
	/** Written verbatim after the well-formed records, to simulate a live write. */
	truncatedTail?: boolean
	records?: unknown[]
}

/** Lay out `<root>/projects/<slug>/<id>.jsonl` the way Claude Code does. */
export function writeClaudeSession(configDir: string, spec: ClaudeSessionSpec): string {
	const slug = spec.cwd.replace(/[^a-zA-Z0-9]/g, "-")
	const dir = path.join(configDir, "projects", slug)

	fs.mkdirSync(dir, { recursive: true })

	const file = path.join(dir, `${spec.id}.jsonl`)
	const base = {
		cwd: spec.cwd,
		gitBranch: spec.gitBranch ?? "main",
		sessionId: spec.id,
		version: "2.1.220",
		userType: "external",
		isSidechain: false,
	}

	const records: unknown[] = spec.records ?? [
		{ type: "queue-operation", operation: "enqueue", timestamp: "2026-07-31T10:00:00.000Z", sessionId: spec.id },
		{
			...base,
			type: "user",
			uuid: "u1",
			parentUuid: null,
			timestamp: "2026-07-31T10:00:01.000Z",
			message: { role: "user", content: [{ type: "text", text: "Fix the flaky test" }] },
		},
		{
			...base,
			type: "assistant",
			uuid: "a1",
			parentUuid: "u1",
			timestamp: "2026-07-31T10:00:02.000Z",
			message: {
				role: "assistant",
				model: "claude-opus-5",
				content: [
					{ type: "thinking", thinking: "considering the retry" },
					{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "src/app.ts" } },
				],
			},
		},
		{
			...base,
			type: "user",
			uuid: "u2",
			parentUuid: "a1",
			timestamp: "2026-07-31T10:00:03.000Z",
			toolUseResult: { ok: true },
			message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
		},
		{
			...base,
			type: "assistant",
			uuid: "a2",
			parentUuid: "u2",
			isSidechain: true,
			timestamp: "2026-07-31T10:00:04.000Z",
			message: { role: "assistant", content: [{ type: "text", text: "subagent output" }] },
		},
		...(spec.aiTitle ? [{ type: "ai-title", sessionId: spec.id, aiTitle: spec.aiTitle }] : []),
	]

	let body = records.map((record) => JSON.stringify(record)).join("\n") + "\n"

	if (spec.truncatedTail) {
		body += '{"type":"assistant","uuid":"a3","message":{"role":"assis'
	}

	fs.writeFileSync(file, body, "utf8")

	return file
}

export interface TumbleTaskSpec {
	id: string
	workspace?: string
	task?: string
	mode?: string
	ts?: number
	/** Omit `history_item.json`, as pre-2025 task directories do. */
	withoutHistoryItem?: boolean
	apiMessages?: unknown[]
	uiMessages?: unknown[]
}

/** Lay out `<root>/tasks/<id>/` the way the extension does. */
export function writeTumbleTask(storageDir: string, spec: TumbleTaskSpec): string {
	const dir = path.join(storageDir, "tasks", spec.id)

	fs.mkdirSync(dir, { recursive: true })

	const ts = spec.ts ?? Date.parse("2026-07-31T11:00:00.000Z")

	const apiMessages = spec.apiMessages ?? [
		{ role: "user", ts, content: [{ type: "text", text: `<task>\n${spec.task ?? "Add a feature"}\n</task>` }] },
		{
			role: "assistant",
			ts: ts + 1000,
			content: [
				{ type: "reasoning", text: "planning" },
				{ type: "tool_use", id: "c1", name: "apply_diff", input: { path: "src/feature.ts" } },
			],
		},
		{ role: "user", ts: ts + 2000, content: [{ type: "tool_result", tool_use_id: "c1", content: "applied" }] },
	]

	fs.writeFileSync(path.join(dir, "api_conversation_history.json"), JSON.stringify(apiMessages), "utf8")

	fs.writeFileSync(
		path.join(dir, "ui_messages.json"),
		JSON.stringify(spec.uiMessages ?? [{ ts, type: "say", say: "text", text: spec.task ?? "Add a feature" }]),
		"utf8",
	)

	if (!spec.withoutHistoryItem) {
		fs.writeFileSync(
			path.join(dir, "history_item.json"),
			JSON.stringify({
				id: spec.id,
				number: 1,
				ts: ts + 2000,
				task: spec.task ?? "Add a feature",
				tokensIn: 100,
				tokensOut: 20,
				totalCost: 0.01,
				workspace: spec.workspace ?? "/tmp/workspace",
				mode: spec.mode ?? "code",
				apiConfigName: "GLM-5.2",
				status: "completed",
			}),
			"utf8",
		)
	}

	return dir
}

export interface AntigravitySessionSpec {
	id: string
	workspace: string
	title?: string
	preview?: string
	lastModifiedTime?: string
	status?: string
	steps?: unknown[]
}

/** Lay out `<root>/conversation_summaries.db` + `brain/<id>/.system_generated/logs/transcript.jsonl`. */
export function writeAntigravitySession(agDir: string, spec: AntigravitySessionSpec): string {
	fs.mkdirSync(agDir, { recursive: true })
	const dbPath = path.join(agDir, "conversation_summaries.db")
	const req = createRequire(import.meta.url)
	const { DatabaseSync } = req("node:sqlite") as {
		DatabaseSync: new (file: string) => {
			exec(sql: string): void
			prepare(sql: string): { run(...params: unknown[]): void }
			close(): void
		}
	}

	const db = new DatabaseSync(dbPath)
	try {
		db.exec(`
			CREATE TABLE IF NOT EXISTS conversation_summaries (
				conversation_id TEXT PRIMARY KEY,
				title TEXT NOT NULL DEFAULT "",
				preview TEXT NOT NULL DEFAULT "",
				step_count INTEGER NOT NULL DEFAULT 0,
				last_modified_time DATETIME NOT NULL,
				workspace_uris TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT "",
				agent_name TEXT NOT NULL DEFAULT "",
				parent_conversation_id TEXT NOT NULL DEFAULT "",
				non_top_level NUMERIC NOT NULL DEFAULT false
			);
		`)
		db.prepare(
			`INSERT OR REPLACE INTO conversation_summaries
			 (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, agent_name, parent_conversation_id, non_top_level)
			 VALUES (?, ?, ?, ?, ?, ?, ?, '', '', 0)`,
		).run(
			spec.id,
			spec.title ?? "Antigravity task",
			spec.preview ?? spec.title ?? "Antigravity task",
			spec.steps?.length ?? 3,
			spec.lastModifiedTime ?? "2026-12-25 12:00:00+00:00",
			JSON.stringify([pathToFileURL(spec.workspace).href]),
			spec.status ?? "CASCADE_RUN_STATUS_IDLE",
		)
	} finally {
		db.close()
	}

	const logsDir = path.join(agDir, "brain", spec.id, ".system_generated", "logs")
	fs.mkdirSync(logsDir, { recursive: true })
	const transcriptFile = path.join(logsDir, "transcript.jsonl")

	const steps = spec.steps ?? [
		{
			step_index: 0,
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			status: "DONE",
			created_at: "2026-12-25T12:00:00Z",
			content: `<USER_REQUEST>\n${spec.title ?? "Antigravity task"}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignored\n</ADDITIONAL_METADATA>`,
		},
		{
			step_index: 1,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: "2026-12-25T12:00:05Z",
			model: "gemini-4-neon-medium",
			thinking: "Checking the implementation",
			response: "Updated the handler and ran tests.",
			tool_calls: [
				{ name: "edit_file", arguments: { Path: `"${path.join(spec.workspace, "src/handler.ts")}"` } },
				{ name: "run_command", arguments: { CommandLine: "pnpm test" } },
			],
		},
		{
			step_index: 2,
			source: "MODEL",
			type: "GENERIC",
			status: "DONE",
			exit_code: 0,
			created_at: "2026-12-25T12:00:06Z",
			content: "All tests passed.",
		},
	]

	fs.writeFileSync(transcriptFile, steps.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8")
	return transcriptFile
}

const HOME_VARIABLES = ["HOME", "USERPROFILE", "APPDATA"] as const

/**
 * Point the home directory (and, on Windows, APPDATA) at an empty temp dir.
 *
 * `$AGENT_INTERCHANGE_TUMBLE_STORAGE` adds a store, it does not replace the
 * VS Code stores `locate.ts` finds under the home directory. Without this a
 * test that lists sessions across workspaces also read the developer's real
 * tasks, which pushed its own fixture out of the default page of results.
 * Returns the function that restores the previous values.
 */
export function isolateHome(): () => void {
	const home = makeTempDir("home")
	const previous = HOME_VARIABLES.map((name) => [name, process.env[name]] as const)

	for (const name of HOME_VARIABLES) {
		process.env[name] = home
	}

	return () => {
		for (const [name, value] of previous) {
			if (value === undefined) {
				delete process.env[name]
			} else {
				process.env[name] = value
			}
		}

		fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
	}
}
