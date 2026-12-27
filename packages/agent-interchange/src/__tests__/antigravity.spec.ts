import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import {
	createHandoff,
	listAntigravitySessions,
	listSessions,
	readAntigravitySession,
	readHandoff,
	readSession,
	renderBriefing,
	searchSessions,
	updateHandoff,
} from "../index.js"
import { createInterchangeServer } from "../mcp/server.js"
import { cleanUserInput } from "../readers/antigravity.js"
import { isolateHome, makeTempDir, writeAntigravitySession, writeTumbleTask } from "./fixtures.js"

describe("Antigravity session integration", () => {
	let workspaceDir: string
	let agDir: string
	let tumbleDir: string
	let handoffRoot: string
	let restoreHome: () => void
	let prevAgEnv: string | undefined
	let prevTumbleEnv: string | undefined
	let prevHandoffEnv: string | undefined

	beforeEach(() => {
		restoreHome = isolateHome()
		workspaceDir = makeTempDir("ag-workspace")
		agDir = makeTempDir("ag-store")
		tumbleDir = makeTempDir("ag-tumble")
		handoffRoot = makeTempDir("ag-handoffs")

		prevAgEnv = process.env.AGENT_INTERCHANGE_ANTIGRAVITY_DIR
		prevTumbleEnv = process.env.AGENT_INTERCHANGE_TUMBLE_STORAGE
		prevHandoffEnv = process.env.AGENT_INTERCHANGE_DIR

		process.env.AGENT_INTERCHANGE_ANTIGRAVITY_DIR = agDir
		process.env.AGENT_INTERCHANGE_TUMBLE_STORAGE = tumbleDir
		process.env.AGENT_INTERCHANGE_DIR = handoffRoot
	})

	afterEach(() => {
		restoreHome()
		if (prevAgEnv === undefined) delete process.env.AGENT_INTERCHANGE_ANTIGRAVITY_DIR
		else process.env.AGENT_INTERCHANGE_ANTIGRAVITY_DIR = prevAgEnv
		if (prevTumbleEnv === undefined) delete process.env.AGENT_INTERCHANGE_TUMBLE_STORAGE
		else process.env.AGENT_INTERCHANGE_TUMBLE_STORAGE = prevTumbleEnv
		if (prevHandoffEnv === undefined) delete process.env.AGENT_INTERCHANGE_DIR
		else process.env.AGENT_INTERCHANGE_DIR = prevHandoffEnv

		for (const dir of [workspaceDir, agDir, tumbleDir, handoffRoot]) {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	it("lists, reads, briefs and searches Antigravity sessions alongside Tumble Code", async () => {
		writeAntigravitySession(agDir, {
			id: "ag-session-1",
			workspace: workspaceDir,
			title: "Refactor auth middleware",
			lastModifiedTime: "2026-12-25 12:30:00+00:00",
		})
		writeTumbleTask(tumbleDir, {
			id: "tc-task-1",
			workspace: workspaceDir,
			task: "Add login rate limiting",
			ts: Date.parse("2026-12-25T11:00:00Z"),
		})

		const agOnly = listAntigravitySessions({ cwd: workspaceDir })
		expect(agOnly).toHaveLength(1)
		expect(agOnly[0]!.agent).toBe("antigravity")
		expect(agOnly[0]!.title).toBe("Refactor auth middleware")

		const unified = listSessions({ cwd: workspaceDir })
		expect(unified.map((s) => s.agent)).toEqual(["antigravity", "tumble-code"])

		const session = await readAntigravitySession("ag-session-1")
		expect(session).toBeDefined()
		expect(session!.messages).toHaveLength(3)
		expect(session!.messages[0]!.blocks[0]).toEqual({ type: "text", text: "Refactor auth middleware" })

		const viaReadSession = await readSession("ag-session-1")
		expect(viaReadSession?.id).toBe("ag-session-1")

		const briefing = renderBriefing(session!)
		expect(briefing).toContain("Antigravity")
		expect(briefing).toContain(path.join(workspaceDir, "src/handler.ts"))
		expect(briefing).toContain("pnpm test")

		const hits = await searchSessions({ query: "Updated the handler", cwd: workspaceDir, agent: "antigravity" })
		expect(hits).toHaveLength(1)
		expect(hits[0]!.session.id).toBe("ag-session-1")
	})

	it("supports handoffs between Antigravity and Tumble Code", async () => {
		writeAntigravitySession(agDir, {
			id: "ag-session-2",
			workspace: workspaceDir,
			title: "Prepare API schema",
		})
		const session = await readAntigravitySession("ag-session-2")
		expect(session).toBeDefined()

		const handoff = await createHandoff({
			session: session!,
			to: "tumble-code",
			nextSteps: ["Wire up the controller"],
		})
		expect(handoff.id).toContain("-ag2tc-")
		expect(handoff.from).toBe("antigravity")
		expect(handoff.to).toBe("tumble-code")

		const updated = await updateHandoff(handoff.id, {
			status: "picked-up",
			pickedUpBy: "tumble-code",
			pickedUpSessionId: "tc-99",
		})
		expect(updated?.status).toBe("picked-up")
		expect(readHandoff(handoff.id)?.from).toBe("antigravity")
	})

	it("exposes Antigravity sessions through the MCP server tools", async () => {
		writeAntigravitySession(agDir, {
			id: "ag-mcp-1",
			workspace: workspaceDir,
			title: "MCP bridge verification",
		})

		const server = createInterchangeServer(workspaceDir)
		const client = new Client({ name: "test", version: "0.0.0" })
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

		try {
			const listRes = await client.callTool({
				name: "list_agent_sessions",
				arguments: { agent: "antigravity" },
			})
			const listText = (listRes.content as Array<{ text: string }>)[0]!.text
			expect(listText).toContain("ag-mcp-1")
			expect(listText).toContain("MCP bridge verification")

			const readRes = await client.callTool({
				name: "read_agent_session",
				arguments: { session_id: "ag-mcp-1" },
			})
			const readText = (readRes.content as Array<{ text: string }>)[0]!.text
			expect(readText).toContain("Antigravity")
			expect(readText).toContain("pnpm test")
		} finally {
			await Promise.all([client.close(), server.close()])
		}
	})

	it("tracks all cwds for multi-workspace sessions and allows MCP read/handoff from secondary workspace", async () => {
		const secondaryWorkspace = makeTempDir("ag-workspace-2")
		try {
			writeAntigravitySession(agDir, {
				id: "ag-multi-1",
				workspace: workspaceDir,
				title: "Cross-workspace refactor",
			})

			// Update SQLite row to hold two workspaces.
			const req = createRequire(import.meta.url)
			const { DatabaseSync } = req("node:sqlite") as {
				DatabaseSync: new (file: string) => {
					prepare(sql: string): { run(...params: unknown[]): void }
					close(): void
				}
			}
			const db = new DatabaseSync(path.join(agDir, "conversation_summaries.db"))
			try {
				db.prepare("UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?").run(
					JSON.stringify([pathToFileURL(workspaceDir).href, pathToFileURL(secondaryWorkspace).href]),
					"ag-multi-1",
				)
			} finally {
				db.close()
			}

			const summary = listAntigravitySessions({ cwd: secondaryWorkspace })
			expect(summary).toHaveLength(1)
			expect(summary[0]!.cwds).toEqual([workspaceDir, secondaryWorkspace])

			const server = createInterchangeServer(secondaryWorkspace)
			const client = new Client({ name: "test", version: "0.0.0" })
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
			await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

			try {
				const readRes = await client.callTool({
					name: "read_agent_session",
					arguments: { session_id: "ag-multi-1" },
				})
				expect((readRes.content as Array<{ text: string }>)[0]!.text).toContain("Cross-workspace refactor")

				const handoffRes = await client.callTool({
					name: "create_handoff",
					arguments: { session_id: "ag-multi-1", to: "tumble-code" },
				})
				expect((handoffRes.content as Array<{ text: string }>)[0]!.text).toContain("created for tumble-code")
			} finally {
				await Promise.all([client.close(), server.close()])
			}
		} finally {
			fs.rmSync(secondaryWorkspace, { recursive: true, force: true })
		}
	})

	it("extracts workspace paths from brain-dir transcripts when SQLite is absent", () => {
		const metaSessionDir = path.join(agDir, "brain", "ag-brain-meta", ".system_generated", "logs")
		fs.mkdirSync(metaSessionDir, { recursive: true })
		fs.writeFileSync(
			path.join(metaSessionDir, "transcript.jsonl"),
			[
				JSON.stringify({
					type: "USER_INPUT",
					created_at: "2026-12-25T12:00:00Z",
					content: `<USER_REQUEST>\nMeta task\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nActive Workspaces:\n- ${workspaceDir}\n</ADDITIONAL_METADATA>`,
				}),
			].join("\n") + "\n",
			"utf8",
		)

		const toolSessionDir = path.join(agDir, "brain", "ag-brain-tool", ".system_generated", "logs")
		fs.mkdirSync(toolSessionDir, { recursive: true })
		fs.writeFileSync(
			path.join(toolSessionDir, "transcript.jsonl"),
			[
				JSON.stringify({
					type: "USER_INPUT",
					created_at: "2026-12-25T12:01:00Z",
					content: "<USER_REQUEST>\nTool task\n</USER_REQUEST>",
				}),
				JSON.stringify({
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-25T12:01:05Z",
					tool_calls: [{ name: "edit_file", arguments: { Path: path.join(workspaceDir, "src/index.ts") } }],
				}),
			].join("\n") + "\n",
			"utf8",
		)

		const otherDir = makeTempDir("ag-other")
		try {
			const matched = listAntigravitySessions({ cwd: workspaceDir })
			expect(matched.map((s) => s.id).sort()).toEqual(["ag-brain-meta", "ag-brain-tool"])
			expect(listAntigravitySessions({ cwd: otherDir })).toEqual([])
		} finally {
			fs.rmSync(otherDir, { recursive: true, force: true })
		}
	})

	it("strips Antigravity wrapper tags in linear time on adversarial unmatched opens", async () => {
		const adversarial = "KEEP_ME" + "<ADDITIONAL_METADATA>".repeat(2500) + "<USER_SETTINGS_CHANGE>".repeat(2500)
		const logsDir = path.join(agDir, "brain", "ag-redos", ".system_generated", "logs")
		fs.mkdirSync(logsDir, { recursive: true })
		fs.writeFileSync(
			path.join(logsDir, "transcript.jsonl"),
			JSON.stringify({
				type: "USER_INPUT",
				created_at: "2026-12-25T12:00:00Z",
				content: adversarial,
			}) + "\n",
			"utf8",
		)

		const session = await readAntigravitySession("ag-redos")
		expect(session?.messages[0]?.blocks[0]).toMatchObject({ type: "text" })
		expect((session?.messages[0]?.blocks[0] as { text: string }).text).toContain("KEEP_ME")

		// Measure the pure tag stripper without filesystem/SQLite/readline I/O,
		// which dominates runtime on Windows CI runners under parallel test load.
		// Take the fastest of a few runs to ignore transient scheduling jitter.
		let fastestMs = Infinity
		let cleaned = ""
		for (let i = 0; i < 3; i++) {
			const before = performance.now()
			cleaned = cleanUserInput(adversarial)
			fastestMs = Math.min(fastestMs, performance.now() - before)
		}

		// The regexes the reader used before stripOneTag scan to the end of the input once per
		// unmatched open tag, so they take quadratic time on this input.
		const before = performance.now()
		adversarial
			.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
			.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
		const quadraticMs = performance.now() - before

		expect(cleaned).toContain("KEEP_ME")
		expect(fastestMs).toBeLessThan(quadraticMs / 2)
	})
})
