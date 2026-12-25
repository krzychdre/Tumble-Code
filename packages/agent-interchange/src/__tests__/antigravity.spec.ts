import * as fs from "node:fs"
import * as path from "node:path"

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
})
