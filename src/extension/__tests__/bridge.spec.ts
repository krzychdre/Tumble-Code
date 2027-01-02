import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

// DEF-C50: after a server restart the first bridge config fetch can fail (the
// session token expired while the server was down). The bridge must try again
// on its own instead of staying offline until VS Code reloads.

const cloud = vi.hoisted(() => {
	const listeners = new Map<string, Array<() => void>>()
	const state = { authenticated: true }
	const instance = {
		cloudAPI: { bridgeConfig: vi.fn() },
		secretValues: () => ["stored-key-value"],
		isAuthenticated: () => state.authenticated,
		on: (event: string, cb: () => void) => listeners.set(event, [...(listeners.get(event) ?? []), cb]),
		off: vi.fn(),
	}
	const starts: Array<() => Promise<void>> = []
	const stops = { count: 0 }
	type Options = {
		onStatusChange?: (status: string) => void
		workspacePath?: string
		repositoryUrl?: string
		secretValues?: () => readonly string[]
		liveTasks?: () => Array<{ taskId: string; messages: readonly unknown[] }>
		snapshot?: (taskId: string) => Promise<{ isRunning?: boolean; currentAsk?: unknown } | null>
		clientKind?: string
		provider?: {
			startTask: (
				taskId: string,
				text: string,
				options?: { mode?: string; profileName?: string; images?: string[]; targetClient?: "vscode" | "cli" },
			) => Promise<void>
		}
	}
	const created: Array<Options> = []
	class BridgeOrchestrator {
		constructor(options: Options) {
			created.push(options)
		}
		start = vi.fn(() => {
			const next = starts.shift()
			return next ? next() : Promise.resolve()
		})
		stop = vi.fn(async () => {
			stops.count++
		})
	}
	return {
		state,
		instance,
		listeners,
		starts,
		stops,
		created,
		BridgeOrchestrator,
		emit: (event: string) => (listeners.get(event) ?? []).forEach((cb) => cb()),
	}
})

vi.mock("vscode", () => ({
	workspace: {
		get workspaceFolders() {
			return []
		},
		getConfiguration: () => ({ get: () => undefined }),
	},
}))
vi.mock("@tumble-code/cloud", async (importOriginal) => ({
	bridgeRetryDelayMs: (await importOriginal<typeof import("@tumble-code/cloud")>()).bridgeRetryDelayMs,
	CloudService: { hasInstance: () => true, instance: cloud.instance },
	BridgeOrchestrator: cloud.BridgeOrchestrator,
}))

// R11: bridgeRetryDelayMs now carries equal jitter. Pin the random source so
// the retry ladder below stays exactly 1 s, 2 s, ... — deterministic tests.
vi.spyOn(Math, "random").mockReturnValue(0.999)

import { setupRemoteControlBridge } from "../bridge"
import { getRemoteControlStatus } from "../remoteControlStatus"
import { panelRegistry } from "../../core/webview/panelRegistry"

describe("setupRemoteControlBridge retry (DEF-C50)", () => {
	let logs: string[]
	let subscriptions: Array<{ dispose: () => void }>

	beforeEach(() => {
		vi.useFakeTimers()
		cloud.state.authenticated = true
		cloud.listeners.clear()
		cloud.starts.length = 0
		cloud.stops.count = 0
		cloud.created.length = 0
		logs = []
		subscriptions = []
	})

	afterEach(() => {
		subscriptions.forEach((s) => s.dispose())
		vi.useRealTimers()
	})

	const postState = vi.fn(async () => {})

	function setup() {
		setupRemoteControlBridge({
			context: { subscriptions } as unknown as vscode.ExtensionContext,
			api: {} as never,
			provider: { postStateToWebview: postState } as never,
			log: (message) => logs.push(message),
		})
	}

	const fail = () => Promise.reject(new Error("401 Unauthorized"))
	const connected = () => logs.filter((l) => l.includes("remote control bridge connected")).length
	const failures = () => logs.filter((l) => l.includes("failed to start")).length

	it("retries a failed start with growing delays until it connects", async () => {
		cloud.starts.push(fail, fail)
		setup()
		await vi.advanceTimersByTimeAsync(0)
		expect(failures()).toBe(1)

		// random()=0.999 → first retry after 999 ms (equal-jitter band, R11).
		await vi.advanceTimersByTimeAsync(998)
		expect(failures()).toBe(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(failures()).toBe(2)

		// Second retry after 1999 ms.
		await vi.advanceTimersByTimeAsync(1998)
		expect(connected()).toBe(0)
		await vi.advanceTimersByTimeAsync(1)
		expect(connected()).toBe(1)
	})

	it("stops retrying after sign-out", async () => {
		cloud.starts.push(fail)
		setup()
		await vi.advanceTimersByTimeAsync(0)
		expect(failures()).toBe(1)

		cloud.state.authenticated = false
		cloud.emit("auth-state-changed")
		await vi.advanceTimersByTimeAsync(120_000)
		expect(failures()).toBe(1)
		expect(connected()).toBe(0)
	})

	it("stops retrying when the extension is disposed", async () => {
		cloud.starts.push(fail)
		setup()
		await vi.advanceTimersByTimeAsync(0)
		subscriptions.forEach((s) => s.dispose())
		subscriptions = []
		await vi.advanceTimersByTimeAsync(120_000)
		expect(failures()).toBe(1)
		expect(connected()).toBe(0)
	})
})

// UI plan §4: the state push carries the bridge status for the CLI status line.
describe("setupRemoteControlBridge status", () => {
	let subscriptions: Array<{ dispose: () => void }>
	const postState = vi.fn(async () => {})
	const createTask = vi.fn(async () => ({}))
	const listConfig = vi.fn(async () => [{ id: "p1", name: "Default" }])

	beforeEach(() => {
		vi.useFakeTimers()
		cloud.state.authenticated = true
		cloud.listeners.clear()
		cloud.starts.length = 0
		cloud.created.length = 0
		postState.mockClear()
		createTask.mockClear()
		listConfig.mockClear()
		listConfig.mockResolvedValue([{ id: "p1", name: "Default" }])
		subscriptions = []
	})

	afterEach(() => {
		subscriptions.forEach((s) => s.dispose())
		vi.useRealTimers()
	})

	function setup() {
		setupRemoteControlBridge({
			context: { subscriptions } as unknown as vscode.ExtensionContext,
			api: {} as never,
			provider: {
				postStateToWebview: postState,
				createTask,
				providerSettingsManager: { listConfig },
			} as never,
			log: () => {},
		})
	}

	it("registers as a VS Code window and starts a web session in the sidebar under the server's id", async () => {
		setup()
		await vi.advanceTimersByTimeAsync(0)

		expect(cloud.created[0]!.clientKind).toBe("vscode")
		await cloud.created[0]!.provider!.startTask("t-new", "fix the build")
		expect(createTask).toHaveBeenCalledWith("fix the build", undefined, undefined, { taskId: "t-new" })
	})

	it("rejects an unknown profileName without calling createTask or mutating settings", async () => {
		setup()
		await vi.advanceTimersByTimeAsync(0)

		await cloud.created[0]!.provider!.startTask("t-bad-prof", "fix the build", {
			mode: "architect",
			profileName: "NonExistent",
		})
		expect(listConfig).toHaveBeenCalledTimes(1)
		expect(createTask).not.toHaveBeenCalled()
	})

	it("forwards validated mode, known profileName, and images to createTask", async () => {
		const png =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
		setup()
		await vi.advanceTimersByTimeAsync(0)

		await cloud.created[0]!.provider!.startTask("t-rich", "fix the build", {
			mode: "architect",
			profileName: "Default",
			images: [png],
			targetClient: "vscode",
		})
		expect(listConfig).toHaveBeenCalledTimes(1)
		expect(createTask).toHaveBeenCalledWith(
			"fix the build",
			[png],
			undefined,
			{ taskId: "t-rich" },
			{
				mode: "architect",
				currentApiConfigName: "Default",
			},
		)
	})

	it("starts a web session in the panel the user was in last", async () => {
		const tabCreateTask = vi.fn(async () => ({}))
		const editorTab = {
			isDisposed: false,
			panelView: { onDidChangeViewState: () => {} },
			createTask: tabCreateTask,
		} as never
		panelRegistry.add(editorTab)
		panelRegistry.markActivated(editorTab)
		try {
			setup()
			await vi.advanceTimersByTimeAsync(0)

			await cloud.created[0]!.provider!.startTask("t-new", "fix the build")
			expect(tabCreateTask).toHaveBeenCalledWith("fix the build", undefined, undefined, { taskId: "t-new" })
			expect(createTask).not.toHaveBeenCalled()
		} finally {
			panelRegistry.remove(editorTab)
		}
	})

	it("follows the orchestrator and pushes state on every change", async () => {
		setup()
		await vi.advanceTimersByTimeAsync(0)

		const options = cloud.created[0]!
		options.onStatusChange?.("connecting")
		expect(getRemoteControlStatus()).toBe("connecting")
		options.onStatusChange?.("connected")
		expect(getRemoteControlStatus()).toBe("connected")
		expect(postState).toHaveBeenCalled()
	})

	it("gives the orchestrator the cloud's stored secret values to redact", async () => {
		setup()
		await vi.advanceTimersByTimeAsync(0)

		expect(cloud.created[0]!.secretValues).toBe(cloud.instance.secretValues)
	})

	it("replays the tasks every open panel holds, with their messages", async () => {
		const message = { ts: 1, type: "say", say: "text", text: "the prompt" }
		const open = { isDisposed: false, ownLiveTasks: () => [{ taskId: "t-1", clineMessages: [message] }] }
		const closing = { isDisposed: true, ownLiveTasks: () => [{ taskId: "t-2", clineMessages: [] }] }
		panelRegistry.add(open as never)
		panelRegistry.add(closing as never)
		try {
			setup()
			await vi.advanceTimersByTimeAsync(0)

			expect(cloud.created[0]!.liveTasks!()).toEqual([{ taskId: "t-1", messages: [message] }])
		} finally {
			panelRegistry.remove(open as never)
			panelRegistry.remove(closing as never)
		}
	})

	const followup = { ts: 5, type: "ask", ask: "followup", text: "Which file?" }
	it.each([
		{ name: "a task waiting on the user", abort: false, taskStatus: "interactive", taskAsk: followup },
		// A background subagent that gave up retrying: aborted, no pending ask.
		{ name: "an aborted task with no pending ask", abort: true, taskStatus: "running", taskAsk: undefined },
		{ name: "an aborted task with an unanswered ask", abort: true, taskStatus: "interactive", taskAsk: followup },
	])("snapshots $name", async ({ abort, taskStatus, taskAsk }) => {
		const task = { taskId: "t-1", taskStatus, taskAsk, abort }
		const panel = { isDisposed: false, findLiveTask: () => task, getState: async () => ({ mode: "code" }) }
		panelRegistry.add(panel as never)
		try {
			setup()
			await vi.advanceTimersByTimeAsync(0)

			const snapshot = await cloud.created[0]!.snapshot!("t-1")
			expect(snapshot!.isRunning).toBe(!abort)
			expect(snapshot!.currentAsk).toBe(abort ? undefined : followup)
		} finally {
			panelRegistry.remove(panel as never)
		}
	})

	it("is offline while a failed start waits for its retry", async () => {
		cloud.starts.push(() => Promise.reject(new Error("fetch failed")))
		setup()
		await vi.advanceTimersByTimeAsync(0)

		expect(getRemoteControlStatus()).toBe("offline")
		expect(postState).toHaveBeenCalled()
	})

	it("is off once signed out", async () => {
		setup()
		await vi.advanceTimersByTimeAsync(0)
		cloud.created[0]!.onStatusChange?.("connected")

		cloud.state.authenticated = false
		cloud.emit("auth-state-changed")
		await vi.advanceTimersByTimeAsync(0)

		expect(getRemoteControlStatus()).toBe("off")
	})

	it("registers the workspace with its git remote", async () => {
		const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-spec-"))
		await fs.mkdir(path.join(workspace, ".git"))
		await fs.writeFile(
			path.join(workspace, ".git", "config"),
			'[remote "origin"]\n\turl = git@github.com:acme/tool.git\n',
		)
		const folders = vi
			.spyOn(vscode.workspace, "workspaceFolders", "get")
			.mockReturnValue([{ uri: { fsPath: workspace } }] as never)
		try {
			setup()
			await vi.advanceTimersByTimeAsync(0)
			await vi.waitFor(() => expect(cloud.created).toHaveLength(1))

			expect(cloud.created[0]).toMatchObject({
				workspacePath: workspace,
				repositoryUrl: "https://github.com/acme/tool.git",
			})
		} finally {
			folders.mockRestore()
			await fs.rm(workspace, { recursive: true, force: true })
		}
	})
})
