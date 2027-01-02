/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

import {
	TumbleCodeEventName,
	TaskBridgeEventName,
	TaskSocketEvents,
	ExtensionSocketEvents,
	TaskBridgeCommandName,
} from "@tumble-code/types"

import {
	BridgeOrchestrator,
	PARTIAL_SEND_INTERVAL_MS,
	type BridgeEventSource,
	type BridgeOrchestratorOptions,
} from "../BridgeOrchestrator.js"
import type { BridgeProvider } from "../types.js"

/** Minimal EventEmitter standing in for both the socket and the API bus. */
class FakeEmitter {
	handlers = new Map<string, Array<(...a: any[]) => void>>()
	emitted: Array<{ event: string; data: any }> = []
	connected = true
	id = "fake-sid"
	/**
	 * socket.io-client's `active`: false once the server refused the handshake
	 * (the socket is destroyed and the manager no longer reconnects it).
	 */
	active = true
	connectCalls = 0
	/** Stands in for the socket.io Manager (socket.io property). Lazily created. */
	private _io: FakeEmitter | null = null

	get io(): FakeEmitter {
		// Lazy — avoids infinite recursion in the constructor (each FakeEmitter
		// would create another FakeEmitter for its .io, which creates another…).
		if (!this._io) this._io = new FakeEmitter()
		return this._io
	}

	on(event: string, cb: (...a: any[]) => void) {
		const list = this.handlers.get(event) ?? []
		list.push(cb)
		this.handlers.set(event, list)
	}
	off(event: string, cb: (...a: any[]) => void) {
		const list = this.handlers.get(event) ?? []
		this.handlers.set(
			event,
			list.filter((h) => h !== cb),
		)
	}
	emit(event: string, data?: any) {
		this.emitted.push({ event, data })
	}
	/** When set, each acked emit waits until the test calls the resolver it pushes here. */
	holdAcks: Array<() => void> | null = null
	/** An acked emit of a task in this set times out, as socket.io's `timeout()` rejects. */
	timedOutTasks = new Set<string>()
	timeout(_ms: number) {
		return {
			emitWithAck: (event: string, data?: any) => {
				this.emitted.push({ event, data })
				if (this.timedOutTasks.has(data?.taskId)) {
					return Promise.reject(new Error("operation has timed out"))
				}
				const held = this.holdAcks
				return held ? new Promise<void>((resolve) => held.push(resolve)) : Promise.resolve()
			},
		}
	}
	removeAllListeners() {
		this.handlers.clear()
	}
	disconnect() {
		this.connected = false
	}
	connect() {
		this.connectCalls++
		this.active = true
	}
	/** Test helper: fire a server-pushed event into the orchestrator's listeners. */
	fire(event: string, ...args: any[]) {
		for (const h of this.handlers.get(event) ?? []) h(...args)
	}
}

function makeProvider() {
	const provider: BridgeProvider = {
		findTask: vi.fn(() => undefined),
		stopTask: vi.fn(async () => false),
		resumeTask: vi.fn(async () => true),
		startTask: vi.fn(async () => {}),
		postStateToWebview: vi.fn(async () => {}),
		contextProxy: { setValue: vi.fn(async () => {}) },
	}
	return provider
}

const CONFIG = {
	userId: "user-1",
	socketBridgeUrl: "http://localhost:8085",
	socketBridgePath: "/bridge/socket.io",
	token: "tok-1",
}

describe("BridgeOrchestrator", () => {
	let socket: FakeEmitter
	let bus: FakeEmitter
	let provider: BridgeProvider
	let ioFactory: ReturnType<typeof vi.fn>

	beforeEach(() => {
		vi.useFakeTimers()
		socket = new FakeEmitter()
		bus = new FakeEmitter()
		provider = makeProvider()
		ioFactory = vi.fn(() => socket)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	function build(opts: Partial<BridgeOrchestratorOptions> = {}) {
		return new BridgeOrchestrator({
			getBridgeConfig: vi.fn(async () => CONFIG),
			provider,
			events: bus as unknown as BridgeEventSource,
			workspacePath: "/work",
			clientKind: "vscode",
			repositoryUrl: "https://github.com/acme/tool.git",
			snapshot: vi.fn(async () => ({ mode: "code", isRunning: true })),
			liveTasks: () => [],
			secretValues: () => [],
			ioFactory: ioFactory as any,
			// Deterministic jitter: the top of the equal-jitter band, so the
			// hand-reconnect delays below stay exactly 1 s, 2 s, ... (R11).
			random: () => 0.999,
			...opts,
		})
	}

	it("does not connect until start() is called", async () => {
		build()
		expect(ioFactory).not.toHaveBeenCalled()
	})

	it("connects and registers the instance on socket connect", async () => {
		const orch = build()
		await orch.start()
		expect(ioFactory).toHaveBeenCalledWith(
			CONFIG.socketBridgeUrl,
			expect.objectContaining({ path: CONFIG.socketBridgePath }),
		)

		socket.fire("connect")
		const register = socket.emitted.find((e) => e.event === ExtensionSocketEvents.REGISTER)
		expect(register).toBeTruthy()
		expect(register!.data).toMatchObject({
			userId: "user-1",
			workspacePath: "/work",
			clientKind: "vscode",
			repositoryUrl: "https://github.com/acme/tool.git",
		})
	})

	it("forwards API Message bus events to the task:event channel", async () => {
		const orch = build()
		await orch.start()
		bus.fire(TumbleCodeEventName.Message, { taskId: "task-9", action: "created", message: { ts: 1, type: "say" } })

		const evt = socket.emitted.find((e) => e.event === TaskSocketEvents.EVENT)
		expect(evt).toBeTruthy()
		expect(evt!.data).toMatchObject({
			type: TaskBridgeEventName.Message,
			taskId: "task-9",
			action: "created",
			// Each window stamps its own worktree root so the backend can attribute
			// the task correctly even when several windows share one cloud account.
			workspacePath: "/work",
		})
	})

	it("redacts repositoryUrl in REGISTER payload", async () => {
		const orch = build({
			repositoryUrl: "https://user:my-stored-token@github.com/org/repo.git",
			secretValues: () => ["my-stored-token"],
		})
		await orch.start()
		socket.fire("connect")
		const reg = socket.emitted.find((e) => e.event === ExtensionSocketEvents.REGISTER)
		expect(reg?.data.repositoryUrl).not.toContain("my-stored-token")
		expect(reg?.data.repositoryUrl).toBe("https://[redacted]@github.com/org/repo.git")
	})

	describe("a streaming message", () => {
		const say = (action: string, ts: number, text: string, partial: boolean) =>
			bus.fire(TumbleCodeEventName.Message, {
				taskId: "t",
				action,
				message: { ts, type: "say", say: "text", text, partial },
			})
		const sent = () =>
			socket.emitted
				.filter((e) => e.event === TaskSocketEvents.EVENT)
				.map((e) => [e.data.message.ts, e.data.message.text, e.data.message.partial])

		it("sends its newest revision once per interval, redacted when sent", async () => {
			const orch = build({ secretValues: () => ["sk-secret-1"] })
			await orch.start()
			say("created", 1, "a", true)
			say("updated", 1, "ab", true)
			say("updated", 1, "abc sk-secret-1", true)
			expect(sent()).toEqual([[1, "a", true]])

			await vi.advanceTimersByTimeAsync(PARTIAL_SEND_INTERVAL_MS)
			expect(sent()).toEqual([
				[1, "a", true],
				[1, "abc [redacted]", true],
			])
			// What was sent is not sent again with the next message.
			say("created", 2, "next", false)
			expect(sent()).toHaveLength(3)
		})

		it("a final message sends the held ones first and replaces its own held revision", async () => {
			const orch = build()
			await orch.start()
			say("updated", 1, "one", true)
			say("updated", 2, "two", true)
			say("updated", 2, "two done", false)
			expect(sent()).toEqual([
				[1, "one", true],
				[2, "two done", false],
			])
			await vi.advanceTimersByTimeAsync(PARTIAL_SEND_INTERVAL_MS)
			expect(sent()).toHaveLength(2)
		})

		it("stop() sends what is held before unregistering", async () => {
			const orch = build()
			await orch.start()
			say("updated", 1, "half", true)
			await orch.stop()
			expect(sent()).toEqual([[1, "half", true]])
			expect(socket.emitted.at(-1)!.event).toBe(ExtensionSocketEvents.UNREGISTER)
		})
	})

	describe("replay on connect", () => {
		const TASKS = [
			{
				taskId: "a",
				messages: [
					{ ts: 1, say: "text", text: "key sk-secret" },
					{ ts: 2, say: "api_req_started" },
				],
			},
			{ taskId: "b", messages: [{ ts: 3, say: "text", text: "second" }] },
		]

		// The replay chains promises only (acks, snapshots); the heartbeat interval
		// would make runAllTimersAsync loop forever.
		async function settle() {
			for (let i = 0; i < 100; i++) await Promise.resolve()
		}

		function sent() {
			return socket.emitted
				.filter((e) => e.event === TaskSocketEvents.EVENT)
				.map((e) => [e.data.type, e.data.taskId, e.data.message?.ts ?? null])
		}

		it("sends every live task's messages in order, then its state", async () => {
			const orch = build({ liveTasks: () => TASKS })
			await orch.start()
			socket.fire("connect")
			await settle()
			expect(sent()).toEqual([
				[TaskBridgeEventName.Message, "a", 1],
				[TaskBridgeEventName.Message, "a", 2],
				[TaskBridgeEventName.InstanceState, "a", null],
				[TaskBridgeEventName.Message, "b", 3],
				[TaskBridgeEventName.InstanceState, "b", null],
			])
			const first = socket.emitted.find((e) => e.event === TaskSocketEvents.EVENT)!.data
			expect(first).toMatchObject({ workspacePath: "/work", message: { say: "text" } })
		})

		it("redacts the stored secrets from a replayed message", async () => {
			const orch = build({ liveTasks: () => TASKS, secretValues: () => ["sk-secret"] })
			await orch.start()
			socket.fire("connect")
			await settle()
			const first = socket.emitted.find((e) => e.event === TaskSocketEvents.EVENT)!.data
			expect(JSON.stringify(first)).not.toContain("sk-secret")
		})

		it("sends one message at a time, each after the previous one's ack", async () => {
			const acks: Array<() => void> = []
			socket.holdAcks = acks
			const orch = build({ liveTasks: () => TASKS })
			await orch.start()
			socket.fire("connect")
			await settle()
			expect(sent()).toEqual([[TaskBridgeEventName.Message, "a", 1]])
			acks.shift()!()
			await settle()
			expect(sent()).toHaveLength(2)
		})

		it("stops a task whose ack timed out and still replays the next task", async () => {
			socket.timedOutTasks.add("a")
			const orch = build({ liveTasks: () => TASKS })
			await orch.start()
			socket.fire("connect")
			await settle()
			expect(sent()).toEqual([
				[TaskBridgeEventName.Message, "a", 1],
				[TaskBridgeEventName.Message, "b", 3],
				[TaskBridgeEventName.InstanceState, "b", null],
			])
		})

		it("replays again on a reconnect and stops a replay whose connection dropped", async () => {
			const acks: Array<() => void> = []
			socket.holdAcks = acks
			const orch = build({ liveTasks: () => TASKS })
			await orch.start()
			socket.fire("connect")
			await settle()
			// The connection drops while the first message waits for its ack.
			socket.connected = false
			acks.shift()!()
			await settle()
			expect(sent()).toHaveLength(1)

			socket.holdAcks = null
			socket.connected = true
			socket.fire("connect")
			await settle()
			expect(sent().slice(1)).toEqual([
				[TaskBridgeEventName.Message, "a", 1],
				[TaskBridgeEventName.Message, "a", 2],
				[TaskBridgeEventName.InstanceState, "a", null],
				[TaskBridgeEventName.Message, "b", 3],
				[TaskBridgeEventName.InstanceState, "b", null],
			])
		})

		it("sends nothing when no task is live", async () => {
			const orch = build()
			await orch.start()
			socket.fire("connect")
			await settle()
			expect(sent()).toEqual([])
		})
	})

	it.each([
		[{ type: TaskBridgeCommandName.StopTask, taskId: "task-9", timestamp: 1 }, "stopTask", ["task-9"]],
		// As the server sends it when a session is started on the web page.
		[
			{ type: TaskBridgeCommandName.StartTask, taskId: "task-9", payload: { text: "fix it" }, timestamp: 1 },
			"startTask",
			["task-9", "fix it"],
		],
	] as const)("dispatches a relayed %o to the provider", async (command, method, args) => {
		const orch = build()
		await orch.start()
		socket.fire(TaskSocketEvents.RELAYED_COMMAND, command)
		await vi.runAllTimersAsync()
		expect(provider[method]).toHaveBeenCalledWith(...args)
	})

	it("sends the task's state after a Stop, so a task this window no longer runs stops showing as running", async () => {
		const orch = build({ snapshot: vi.fn(async () => ({ mode: "code", isRunning: false })) })
		await orch.start()
		socket.fire(TaskSocketEvents.RELAYED_COMMAND, {
			type: TaskBridgeCommandName.StopTask,
			taskId: "task-9",
			timestamp: 1,
		})
		await vi.runAllTimersAsync()
		const states = socket.emitted.filter((e) => e.data?.type === TaskBridgeEventName.InstanceState)
		expect(states.map((e) => e.data)).toEqual([expect.objectContaining({ taskId: "task-9", isRunning: false })])
	})

	it("ignores malformed relayed commands without throwing", async () => {
		const orch = build()
		await orch.start()
		socket.fire(TaskSocketEvents.RELAYED_COMMAND, { type: "not_a_command", foo: 1 })
		await vi.runAllTimersAsync()
		expect(provider.stopTask).not.toHaveBeenCalled()
	})

	it("dispatches enriched start_task and drops invalid image/mode payloads", async () => {
		const png =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
		const orch = build()
		await orch.start()

		socket.fire(TaskSocketEvents.RELAYED_COMMAND, {
			type: TaskBridgeCommandName.StartTask,
			taskId: "task-rich",
			payload: {
				text: "inspect",
				mode: "debug",
				profileName: "Default",
				images: [png],
				targetClient: "cli",
			},
			timestamp: 1,
		})
		socket.fire(TaskSocketEvents.RELAYED_COMMAND, {
			type: TaskBridgeCommandName.StartTask,
			taskId: "task-bad-svg",
			payload: {
				text: "inspect",
				images: ["data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="],
			},
			timestamp: 2,
		})
		socket.fire(TaskSocketEvents.RELAYED_COMMAND, {
			type: TaskBridgeCommandName.StartTask,
			taskId: "task-bad-mode",
			payload: {
				text: "inspect",
				mode: "INVALID MODE!",
			},
			timestamp: 3,
		})
		await vi.runAllTimersAsync()

		expect(provider.startTask).toHaveBeenCalledTimes(1)
		expect(provider.startTask).toHaveBeenCalledWith("task-rich", "inspect", {
			mode: "debug",
			profileName: "Default",
			images: [png],
			targetClient: "cli",
		})
	})

	it("redacts secrets on outbound subtask_tree events and drops malformed ones", async () => {
		const orch = build({ secretValues: () => ["sk-live-secret-999"] })
		await orch.start()

		bus.fire(TaskBridgeEventName.SubtaskTree, {
			taskId: "parent-1",
			subtaskCount: 1,
			subtasks: [
				{
					id: "child-1",
					title: "Fix auth using sk-live-secret-999",
					hoverTitle: "token=sk-live-secret-999",
					messageCount: 3,
					grade: "clean",
					gradeLabel: "Clean",
					children: [],
				},
			],
		})
		bus.fire(TaskBridgeEventName.SubtaskTree, {
			taskId: "parent-1",
			subtaskCount: -1,
			subtasks: "not-an-array",
		})

		const events = socket.emitted.filter(
			(e) => e.event === TaskSocketEvents.EVENT && e.data?.type === TaskBridgeEventName.SubtaskTree,
		)
		expect(events).toHaveLength(1)
		const emitted = events[0]!.data
		expect(JSON.stringify(emitted)).not.toContain("sk-live-secret-999")
		expect(emitted.subtasks[0].title).toContain("[redacted]")
		expect(emitted.subtasks[0].hoverTitle).toContain("[redacted]")
	})

	it("stop() tears down and stops forwarding bus events", async () => {
		const orch = build()
		await orch.start()
		await orch.stop()
		expect(socket.connected).toBe(false)

		// A bus event after stop must not be forwarded (listeners removed).
		const before = socket.emitted.length
		bus.fire(TumbleCodeEventName.Message, { taskId: "t", action: "x", message: {} })
		expect(socket.emitted.length).toBe(before)
	})

	it("logs connect_error with auth/network classification", async () => {
		const logs: string[] = []
		const orch = build({ log: (...args: unknown[]) => logs.push(args.join(" ")) })
		await orch.start()
		socket.fire("connect_error", new Error("token expired"))
		expect(
			logs.some((l) => l.includes("connect_error") && l.includes("token expired") && l.includes("(auth)")),
		).toBe(true)

		socket.fire("connect_error", new Error("xhr poll error"))
		expect(
			logs.some(
				(l) => l.includes("connect_error") && l.includes("xhr poll error") && l.includes("(network/server)"),
			),
		).toBe(true)
	})

	it("logs reconnect_attempt #1 and every 5th, skips 2-4", async () => {
		const logs: string[] = []
		const orch = build({ log: (...args: unknown[]) => logs.push(args.join(" ")) })
		await orch.start()
		const manager = (socket as any).io as FakeEmitter

		// Attempt 1 — logged
		manager.fire("reconnect_attempt", 1)
		expect(logs.some((l) => l.includes("reconnect attempt #1"))).toBe(true)

		// Attempts 2-4 — NOT logged (throttled)
		logs.length = 0
		manager.fire("reconnect_attempt", 2)
		manager.fire("reconnect_attempt", 3)
		manager.fire("reconnect_attempt", 4)
		expect(logs.filter((l) => l.includes("reconnect attempt"))).toHaveLength(0)

		// Attempt 5 — logged
		manager.fire("reconnect_attempt", 5)
		expect(logs.some((l) => l.includes("reconnect attempt #5"))).toBe(true)
	})

	it("logs reconnect_failed when manager gives up", async () => {
		const logs: string[] = []
		const orch = build({ log: (...args: unknown[]) => logs.push(args.join(" ")) })
		await orch.start()
		const manager = (socket as any).io as FakeEmitter

		manager.fire("reconnect_failed")
		expect(logs.some((l) => l.includes("reconnect failed") && l.includes("offline"))).toBe(true)
	})

	it("cleans up manager-level listeners on stop()", async () => {
		const orch = build()
		await orch.start()
		const manager = (socket as any).io as FakeEmitter
		expect(manager.handlers.get("reconnect_attempt")?.length ?? 0).toBeGreaterThan(0)
		expect(manager.handlers.get("reconnect_failed")?.length ?? 0).toBeGreaterThan(0)
		await orch.stop()
		expect(manager.handlers.get("reconnect_attempt")?.length ?? 0).toBe(0)
		expect(manager.handlers.get("reconnect_failed")?.length ?? 0).toBe(0)
	})

	it("resets reconnect counter on successful connect", async () => {
		const logs: string[] = []
		const orch = build({ log: (...args: unknown[]) => logs.push(args.join(" ")) })
		await orch.start()
		const manager = (socket as any).io as FakeEmitter

		// Simulate a few reconnect attempts
		manager.fire("reconnect_attempt", 3)
		// Successful connect resets the counter
		socket.fire("connect")
		// Next attempt 1 should be logged again (counter was reset)
		logs.length = 0
		manager.fire("reconnect_attempt", 1)
		expect(logs.some((l) => l.includes("reconnect attempt #1"))).toBe(true)
	})

	describe("handshake refused by the server (DEF-C50)", () => {
		function refuse(message = "invalid token") {
			// What socket.io-client 4.8 does on a server CONNECT_ERROR: destroy the
			// socket (active = false, no automatic reconnection), then emit.
			socket.connected = false
			socket.active = false
			socket.fire("connect_error", new Error(message))
		}

		it("reconnects by hand with growing delays until the server accepts", async () => {
			const orch = build()
			await orch.start()

			// random()=0.999 → first delay 999 ms (equal-jitter band, R11).
			refuse()
			await vi.advanceTimersByTimeAsync(998)
			expect(socket.connectCalls).toBe(0)
			await vi.advanceTimersByTimeAsync(1)
			expect(socket.connectCalls).toBe(1)

			refuse()
			await vi.advanceTimersByTimeAsync(1998)
			expect(socket.connectCalls).toBe(1)
			await vi.advanceTimersByTimeAsync(1)
			expect(socket.connectCalls).toBe(2)

			// A successful connect resets the delay back to the first step.
			socket.connected = true
			socket.fire("connect")
			refuse()
			await vi.advanceTimersByTimeAsync(999)
			expect(socket.connectCalls).toBe(3)
		})

		it("caps the delay at one minute and keeps retrying", async () => {
			const orch = build()
			await orch.start()
			for (let i = 0; i < 10; i++) {
				refuse()
				await vi.advanceTimersByTimeAsync(60_000)
			}
			expect(socket.connectCalls).toBe(10)
		})

		it("leaves transport errors to socket.io's own reconnection", async () => {
			const orch = build()
			await orch.start()
			socket.connected = false
			// active stays true: the manager is already reconnecting.
			socket.fire("connect_error", new Error("xhr poll error"))
			await vi.advanceTimersByTimeAsync(120_000)
			expect(socket.connectCalls).toBe(0)
		})

		it("stop() cancels a pending reconnect", async () => {
			const orch = build()
			await orch.start()
			refuse()
			await orch.stop()
			await vi.advanceTimersByTimeAsync(120_000)
			expect(socket.connectCalls).toBe(0)
		})
	})

	it("rolls back started when getBridgeConfig() fails so a later start() retries", async () => {
		const getBridgeConfig = vi.fn().mockRejectedValueOnce(new Error("temporary outage")).mockResolvedValueOnce({
			userId: "u-1",
			socketBridgeUrl: "https://bridge.example",
			token: "tok-2",
		})
		const orch = build({ getBridgeConfig })

		await expect(orch.start()).rejects.toThrow("temporary outage")
		await orch.start()

		expect(getBridgeConfig).toHaveBeenCalledTimes(2)
		expect(socket.connected).toBe(true)
	})

	it("does not connect when stop() is called while getBridgeConfig() is pending", async () => {
		let resolveConfig!: (cfg: any) => void
		const ioFactory = vi.fn(() => socket as any)
		const getBridgeConfig = vi.fn(
			() =>
				new Promise<any>((resolve) => {
					resolveConfig = resolve
				}),
		)
		const orch = build({ getBridgeConfig, ioFactory: ioFactory as any })

		const starting = orch.start()
		await orch.stop()
		resolveConfig({ userId: "u-1", socketBridgeUrl: "https://bridge.example", token: "tok-1" })
		await starting

		expect(ioFactory).not.toHaveBeenCalled()
	})
})
