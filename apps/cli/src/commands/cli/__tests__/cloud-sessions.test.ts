import type { CliCloudAuthApi, CloudTaskHandoff, CloudTaskListResponse } from "@tumble-code/types"

import {
	MAX_HANDOFF_PROMPT_CHARS,
	buildCloudHandoffPrompt,
	fetchCloudTaskHandoff,
	listCloudSessions,
	searchCloudSessions,
	type CloudSessionsDependencies,
} from "../cloud-sessions.js"

const SAMPLE_RESPONSE: CloudTaskListResponse = {
	tasks: [
		{
			id: "task-1",
			title: "Fix retry bug in payments",
			clientKind: "vscode",
			messageCount: 5,
			tokensIn: 1000,
			tokensOut: 250,
			cacheReads: 0,
			cacheWrites: 0,
			cost: 0.12,
			durationMs: 3000,
			runCost: 0.12,
			runTokens: 1250,
			runDurationMs: 3000,
			grade: "clean",
			gradeLabel: "Clean",
			completed: true,
			isShared: false,
			createdAt: "2027-01-01T00:00:00Z",
			updatedAt: "2027-01-01T01:00:00Z",
		},
	],
	total: 1,
	limit: 25,
	offset: 0,
	hasMore: false,
}

const SAMPLE_HANDOFF: CloudTaskHandoff = {
	taskId: "task-1",
	title: "Fix retry bug in payments",
	status: "open",
	createdAt: "2027-01-01T00:00:00Z",
	updatedAt: "2027-01-01T01:00:00Z",
	gitBranch: "feat/retry",
	handoffMarkdown: "---\nid: h1\n---\n# Fix retry bug in payments\n",
	truncated: false,
	messages: [{ role: "user", text: "Fix the retry loop", ts: 1000 }],
}

function makeDeps(overrides: {
	authenticated?: boolean
	cloudApiUrl?: string
	listCloudTasks?: CliCloudAuthApi["listCloudTasks"]
	getCloudTaskHandoff?: CliCloudAuthApi["getCloudTaskHandoff"]
}) {
	const chunks: string[] = []
	const listCloudTasks = overrides.listCloudTasks ?? vi.fn(async () => SAMPLE_RESPONSE)
	const getCloudTaskHandoff = overrides.getCloudTaskHandoff ?? vi.fn(async () => SAMPLE_HANDOFF)
	const dispose = vi.fn()

	const deps: CloudSessionsDependencies = {
		loadSettings: async () => ({
			cloudApiUrl: overrides.cloudApiUrl ?? "https://cloud.example",
		}),
		env: {},
		createCloudAuth: async () => ({
			login: async () => {},
			handleAuthCallback: async () => {},
			logout: async () => {},
			getStatus: () => ({
				authenticated: overrides.authenticated ?? true,
				state: overrides.authenticated === false ? "logged-out" : "active-session",
				cloudApiUrl: "https://cloud.example",
			}),
			waitForSettledSession: async () => ({
				authenticated: overrides.authenticated ?? true,
				state: overrides.authenticated === false ? "logged-out" : "active-session",
				cloudApiUrl: "https://cloud.example",
			}),
			listCloudTasks,
			getCloudTaskHandoff,
			dispose,
		}),
		write: (text) => chunks.push(text),
	}

	return { deps, listCloudTasks, getCloudTaskHandoff, dispose, output: () => chunks.join("") }
}

describe("cloud-sessions CLI commands", () => {
	it("lists cloud sessions in JSON and forwards clamped filters", async () => {
		const { deps, listCloudTasks, dispose, output } = makeDeps({})

		await listCloudSessions({ format: "json", limit: 999, offset: 0, client: "cli" }, deps)

		expect(listCloudTasks).toHaveBeenCalledWith({
			limit: 100,
			offset: 0,
			clientKind: "cli",
		})
		expect(JSON.parse(output())).toEqual(SAMPLE_RESPONSE)
		expect(dispose).toHaveBeenCalledTimes(1)
	})

	it("rejects invalid limit, offset, and client options", async () => {
		const { deps } = makeDeps({})

		await expect(listCloudSessions({ limit: Number.NaN }, deps)).rejects.toThrow("Invalid limit")
		await expect(listCloudSessions({ limit: 0 }, deps)).rejects.toThrow("Invalid limit")
		await expect(listCloudSessions({ offset: -1 }, deps)).rejects.toThrow("Invalid offset")
		await expect(listCloudSessions({ offset: Number.NaN }, deps)).rejects.toThrow("Invalid offset")
		await expect(searchCloudSessions("test", { client: "web" }, deps)).rejects.toThrow("Invalid client")
	})

	it("searches cloud sessions in text format", async () => {
		const { deps, listCloudTasks, output } = makeDeps({})

		await searchCloudSessions("retry bug", { format: "text" }, deps)

		expect(listCloudTasks).toHaveBeenCalledWith({ q: "retry bug" })
		expect(output()).toContain("task-1\t")
		expect(output()).toContain("\tvscode\t$0.12\tclean\tFix retry bug in payments")
	})

	it("fails with actionable message when unauthenticated", async () => {
		const { deps, dispose } = makeDeps({ authenticated: false })

		await expect(listCloudSessions({}, deps)).rejects.toThrow("tumble auth cloud login")
		expect(dispose).toHaveBeenCalledTimes(1)
	})

	it("fails with actionable message when cloudApiUrl is not configured", async () => {
		const { deps } = makeDeps({})
		deps.loadSettings = async () => ({})

		await expect(searchCloudSessions("test", {}, deps)).rejects.toThrow("No Tumble Code Cloud is configured")
	})

	it("rejects empty search queries", async () => {
		const { deps } = makeDeps({})

		await expect(searchCloudSessions("   ", {}, deps)).rejects.toThrow("Search query must not be empty.")
	})

	it("validates task ID before fetching handoff briefing", async () => {
		const { deps, getCloudTaskHandoff } = makeDeps({})

		for (const badId of ["", "../evil", "a/b", ".hidden"]) {
			await expect(fetchCloudTaskHandoff(badId, deps)).rejects.toThrow("Invalid cloud task ID")
		}
		expect(getCloudTaskHandoff).not.toHaveBeenCalled()
	})

	it("fetches handoff briefing with includeMessages and cleans up", async () => {
		const { deps, getCloudTaskHandoff, dispose } = makeDeps({})

		const res = await fetchCloudTaskHandoff("task-1", deps)

		expect(res).toEqual(SAMPLE_HANDOFF)
		expect(getCloudTaskHandoff).toHaveBeenCalledWith("task-1", { includeMessages: true })
		expect(dispose).toHaveBeenCalledTimes(1)
	})

	it("fails cleanly on unauthenticated and 404 handoff responses", async () => {
		const unauth = makeDeps({ authenticated: false })
		await expect(fetchCloudTaskHandoff("task-1", unauth.deps)).rejects.toThrow("tumble auth cloud login")
		expect(unauth.dispose).toHaveBeenCalledTimes(1)

		const missing = makeDeps({
			getCloudTaskHandoff: vi.fn(async () => {
				throw new Error("Resource not found: /api/tasks/task-404/handoff")
			}),
		})
		await expect(fetchCloudTaskHandoff("task-404", missing.deps)).rejects.toThrow("Resource not found")
		expect(missing.dispose).toHaveBeenCalledTimes(1)
	})

	it("caps oversized handoff prompt payloads", () => {
		const prompt = buildCloudHandoffPrompt({
			...SAMPLE_HANDOFF,
			handoffMarkdown: "x".repeat(MAX_HANDOFF_PROMPT_CHARS + 50_000),
		})

		expect(prompt.length).toBeLessThanOrEqual(MAX_HANDOFF_PROMPT_CHARS)
		expect(prompt).toContain("[Handoff briefing truncated due to size limit.]")
	})
})
