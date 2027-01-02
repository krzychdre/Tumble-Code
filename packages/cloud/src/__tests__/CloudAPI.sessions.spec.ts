// CloudAPI sessions methods against a stubbed fetch: dynamic base URL,
// Bearer auth, query serialization, and strict Zod parsing (no JSON null).

import type { AuthService } from "@tumble-code/types"
import type { ExtensionContext } from "vscode"

import { CloudAPI } from "../CloudAPI.js"

const apiUrl = vi.hoisted(() => ({ current: "http://cloud.test" }))

vi.mock("../config", () => ({
	getTumbleCodeApiUrl: () => apiUrl.current,
}))

const fetchMock = vi.fn()

const CONTEXT = { extension: { packageJSON: { version: "1.0.0" } } } as unknown as ExtensionContext

const SUMMARY = {
	id: "t-1",
	title: "Fix retry bug",
	projectId: "p-1",
	projectName: "Alpha",
	workspacePath: "/work/alpha",
	clientKind: "vscode",
	models: "claude-sonnet-4",
	primaryModel: "claude-sonnet-4",
	messageCount: 4,
	tokensIn: 1000,
	tokensOut: 200,
	cacheReads: 500,
	cacheWrites: 0,
	cost: 0.12,
	durationMs: 4000,
	runCost: 0.12,
	runTokens: 1200,
	runDurationMs: 4000,
	grade: "clean",
	gradeLabel: "Clean",
	completed: true,
	isShared: true,
	shareUrl: "http://cloud.test/shared/tok",
	shareVisibility: "organization",
	createdAt: "2027-01-01T00:00:00Z",
	updatedAt: "2027-01-01T01:00:00Z",
}

function answer(status: number, body: unknown) {
	fetchMock.mockResolvedValueOnce(
		new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
	)
}

function lastRequest() {
	const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]!
	const parsed = new URL(url as string)
	return {
		origin: parsed.origin,
		path: parsed.pathname,
		query: Object.fromEntries(parsed.searchParams),
		method: (init as RequestInit).method,
		authorization: (init as RequestInit & { headers: Record<string, string> }).headers.Authorization,
	}
}

describe("CloudAPI sessions methods", () => {
	let api: CloudAPI

	beforeEach(() => {
		apiUrl.current = "http://cloud.test"
		fetchMock.mockReset()
		vi.stubGlobal("fetch", fetchMock)
		api = new CloudAPI({ getSessionToken: () => "tok-abc" } as unknown as AuthService, CONTEXT, () => {})
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("lists cloud tasks with filters and parses Zod response", async () => {
		answer(200, { tasks: [SUMMARY], total: 1, limit: 10, offset: 0, hasMore: false })

		const res = await api.listCloudTasks({
			q: "retry",
			projectId: "p-1",
			clientKind: "vscode",
			completed: true,
			sort: "cost",
			dir: "desc",
			limit: 10,
			offset: 0,
		})

		expect(res.tasks[0]?.id).toBe("t-1")
		expect(lastRequest()).toEqual({
			origin: "http://cloud.test",
			path: "/api/tasks",
			query: {
				q: "retry",
				project_id: "p-1",
				client_kind: "vscode",
				completed: "true",
				sort: "cost",
				dir: "desc",
				limit: "10",
				offset: "0",
			},
			method: "GET",
			authorization: "Bearer tok-abc",
		})
	})

	it("rejects JSON null on optional fields via strict Zod schema", async () => {
		answer(200, {
			tasks: [{ ...SUMMARY, shareUrl: null }],
			total: 1,
			limit: 25,
			offset: 0,
			hasMore: false,
		})

		await expect(api.listCloudTasks()).rejects.toThrow()
	})

	it("fetches task detail, subtasks, messages, deletes and unshares using dynamic base URL", async () => {
		apiUrl.current = "https://custom.cloud"

		answer(200, {
			...SUMMARY,
			quality: {
				grade: "clean",
				gradeLabel: "Clean",
				requests: 2,
				errors: 0,
				retries: 0,
				interventions: 0,
				completionReplies: 0,
				condense: 0,
				tools: 1,
				toolPaths: 1,
				distinctToolPaths: 1,
				repeatedWork: 0,
				completed: true,
			},
			subtaskCount: 1,
			isLive: false,
		})
		const detail = await api.getCloudTask("t/1")
		expect(detail.subtaskCount).toBe(1)
		expect(lastRequest().origin).toBe("https://custom.cloud")
		expect(lastRequest().path).toBe("/api/tasks/t%2F1")

		answer(200, { taskId: "t/1", total: 0, subtasks: [] })
		expect((await api.getCloudTaskSubtasks("t/1")).total).toBe(0)
		expect(lastRequest().path).toBe("/api/tasks/t%2F1/subtasks")

		answer(200, {
			taskId: "t/1",
			total: 1,
			limit: 50,
			offset: 0,
			order: "desc",
			hasMore: false,
			messages: [
				{
					id: "m1",
					messageTs: 1000,
					isPartial: false,
					tokensIn: 10,
					tokensOut: 5,
					cost: 0.01,
					durationMs: 100,
					data: { ts: 1000, text: "hi" },
				},
			],
		})
		expect((await api.getCloudTaskMessages("t/1", { order: "desc", limit: 50 })).messages).toHaveLength(1)
		expect(lastRequest().path).toBe("/api/tasks/t%2F1/messages")

		answer(200, { success: true, deleted: 2 })
		expect(await api.deleteCloudTask("t/1", true)).toEqual({ success: true, deleted: 2 })
		expect(lastRequest().method).toBe("DELETE")
		expect(lastRequest().query).toEqual({ include_subtasks: "true" })

		answer(200, { success: true, revoked: true })
		expect(await api.unshareTask("t/1")).toEqual({ success: true, revoked: true })
		expect(lastRequest().method).toBe("DELETE")
		expect(lastRequest().path).toBe("/api/extension/share/t%2F1")
	})

	it("fetches handoff briefing with URL-encoded taskId, query params, and strict Zod parsing", async () => {
		apiUrl.current = "https://handoff.cloud"
		answer(200, {
			taskId: "t/1",
			title: "Fix retry bug",
			status: "open",
			createdAt: "2027-01-01T00:00:00Z",
			updatedAt: "2027-01-01T01:00:00Z",
			gitBranch: "feat/retry",
			handoffMarkdown: "---\nid: h1\n---\n# Fix retry bug\n",
			truncated: false,
			messages: [{ role: "user", text: "Fix it", ts: 1000 }],
		})

		const handoff = await api.getCloudTaskHandoff("t/1", { includeMessages: true, messageLimit: 25 })
		expect(handoff.taskId).toBe("t/1")
		expect(handoff.messages).toHaveLength(1)
		expect(lastRequest()).toEqual({
			origin: "https://handoff.cloud",
			path: "/api/tasks/t%2F1/handoff",
			query: { include_messages: "true", message_limit: "25" },
			method: "GET",
			authorization: "Bearer tok-abc",
		})

		// Reject JSON null on optional fields (Zod .optional() without .nullable()).
		answer(200, {
			taskId: "t/1",
			title: "Fix retry bug",
			status: "open",
			createdAt: "2027-01-01T00:00:00Z",
			updatedAt: "2027-01-01T01:00:00Z",
			note: null,
			handoffMarkdown: "# Fix retry bug\n",
			truncated: false,
		})
		await expect(api.getCloudTaskHandoff("t/1")).rejects.toThrow()
	})
})
