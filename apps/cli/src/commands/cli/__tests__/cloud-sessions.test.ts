import type { CliCloudAuthApi, CloudTaskListResponse } from "@tumble-code/types"

import { listCloudSessions, searchCloudSessions, type CloudSessionsDependencies } from "../cloud-sessions.js"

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

function makeDeps(overrides: {
	authenticated?: boolean
	cloudApiUrl?: string
	listCloudTasks?: CliCloudAuthApi["listCloudTasks"]
}) {
	const chunks: string[] = []
	const listCloudTasks = overrides.listCloudTasks ?? vi.fn(async () => SAMPLE_RESPONSE)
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
			dispose,
		}),
		write: (text) => chunks.push(text),
	}

	return { deps, listCloudTasks, dispose, output: () => chunks.join("") }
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
})
