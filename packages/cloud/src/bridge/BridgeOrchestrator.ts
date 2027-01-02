import { io, type Socket } from "socket.io-client"

import {
	TumbleCodeEventName,
	TaskBridgeEventName,
	TaskSocketEvents,
	ExtensionSocketEvents,
	TaskBridgeCommandName,
	HEARTBEAT_INTERVAL_MS,
	taskBridgeCommandSchema,
	taskBridgeSubtaskTreeEventSchema,
	type TaskBridgeCommand,
	type RemoteControlStatus,
	type ClientKind,
} from "@tumble-code/types"

import { backoffDelayMs } from "@tumble-code/core/backoff"
import { redactSecrets } from "@tumble-code/core/redact"
import { dispatchBridgeCommand } from "./commandHandlers.js"
import type { BridgeConfig, BridgeProvider, InstanceStatePayload } from "./types.js"

type Logger = (...args: unknown[]) => void

type BusListener = (...args: unknown[]) => void

const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 60_000

/** How long one replayed message may wait for the server's ack before the replay gives up. */
const REPLAY_ACK_TIMEOUT_MS = 10_000

/**
 * How often a streaming message is sent. The task updates it on every chunk
 * with its whole text so far; only the newest revision is sent per interval.
 */
export const PARTIAL_SEND_INTERVAL_MS = 250

/**
 * Delay before the given retry (0-based) of a bridge connection the server
 * refused: 1 s, 2 s, 4 s, ... capped at one minute, with equal jitter so
 * windows that restart together do not reconnect on the same tick (R11).
 * Also used by the extension host to retry a bridge start that failed.
 * `random` is injectable for deterministic tests.
 */
export function bridgeRetryDelayMs(attempt: number, random: () => number = Math.random): number {
	return backoffDelayMs(attempt, { baseMs: RETRY_BASE_MS, capMs: RETRY_MAX_MS, random })
}

/** A task the extension holds, with the messages it has so far. */
export interface BridgeLiveTask {
	taskId: string
	messages: readonly unknown[]
}

/** The slice of the extension `API` event bus the orchestrator subscribes to. */
export interface BridgeEventSource {
	on(event: string, listener: BusListener): void
	off(event: string, listener: BusListener): void
}

export interface BridgeOrchestratorOptions {
	/** Fetch a fresh bridge config (short-lived token) — re-called on every (re)connect. */
	getBridgeConfig: () => Promise<BridgeConfig>
	provider: BridgeProvider
	events: BridgeEventSource
	workspacePath: string
	/** The workspace's sanitized https remote (`getGitRepositoryInfo`); absent without git or a remote. */
	repositoryUrl?: string
	/** Which client this window is; the server opens and starts tasks only in a VS Code window. */
	clientKind: ClientKind
	/** Build the live header/control snapshot for the active task. */
	snapshot: (taskId: string) => Promise<InstanceStatePayload | null>
	/** Every task the extension holds, replayed to the server on each connect. */
	liveTasks: () => BridgeLiveTask[]
	/** The stored secret values (`CloudService.secretValues`), redacted from every task event. */
	secretValues: () => readonly string[]
	log?: Logger
	/** Injectable for tests; defaults to the real socket.io-client. */
	ioFactory?: typeof io
	/**
	 * Re-arm the socket.io manager after `reconnect_failed` (R11). Once the
	 * manager exhausts its reconnection attempts the socket stays dead until
	 * the next VS Code reload; with this delay (milliseconds) the orchestrator
	 * calls `socket.connect()` again, restarting the manager's reconnect
	 * cycle with a fresh bridge token. `0` (default) keeps the old
	 * give-up-after-reconnect_failed behaviour.
	 */
	reconnectRearmDelayMs?: number
	/** Random source in [0, 1) for the re-arm backoff; injectable for deterministic tests. */
	random?: () => number
	/**
	 * Called when the connection changes (UI plan §4, the CLI status line):
	 * "connecting" from start() and after a drop socket.io will retry,
	 * "connected", and "offline" after a failed attempt (even while socket.io
	 * keeps retrying), a drop it will not retry, or when it gives up.
	 */
	onStatusChange?: (status: BridgeConnectionStatus) => void
}

type BridgeConnectionStatus = Exclude<RemoteControlStatus, "off">

/**
 * Connects the extension to the cloud socket.io bridge and wires it both ways:
 *
 * - **up** (extension → server): registers an instance, heartbeats, and forwards
 *   live task events (`message`, `instanceState`) so the web cockpit renders live.
 * - **down** (server → extension): receives relayed browser commands and dispatches
 *   them to the verified control entry points via {@link dispatchBridgeCommand}.
 *
 * The orchestrator only ever connects when started (the opt-in setting gate lives
 * in the extension host); `stop()` fully tears down the socket, heartbeat, and bus
 * subscriptions so toggling the setting off severs remote control immediately.
 */
export class BridgeOrchestrator {
	private socket: Socket | null = null
	private heartbeat: ReturnType<typeof setInterval> | null = null
	private userId: string | null = null
	private started = false
	private readonly listeners: Array<[string, BusListener]> = []

	/** Reconnect attempt counter for throttled logging. */
	private reconnectAttempt = 0

	/** Manual reconnects after the server refused the handshake (DEF-C50). */
	private refusedRetry = 0
	private refusedRetryTimer: ReturnType<typeof setTimeout> | null = null

	/** Manual re-arms after the manager gave up reconnecting (R11). */
	private rearmRetry = 0
	private rearmTimer: ReturnType<typeof setTimeout> | null = null

	private currentStatus: BridgeConnectionStatus = "connecting"

	/** Bumped on every connect, so a replay still running from the previous one stops. */
	private replayRun = 0

	/** The newest unsent revision of each streaming message, by `taskId:ts`. */
	private readonly heldPartials = new Map<string, Record<string, unknown>>()
	private partialTimer: ReturnType<typeof setTimeout> | null = null

	constructor(private readonly options: BridgeOrchestratorOptions) {}

	/** The connection as last reported through `onStatusChange`. */
	get status(): BridgeConnectionStatus {
		return this.currentStatus
	}

	private setStatus(status: BridgeConnectionStatus, force = false) {
		if (!force && status === this.currentStatus) return
		this.currentStatus = status
		this.options.onStatusChange?.(status)
	}

	private log(...args: unknown[]) {
		this.options.log?.("[BridgeOrchestrator]", ...args)
	}

	get isConnected(): boolean {
		return this.socket?.connected ?? false
	}

	async start(): Promise<void> {
		if (this.started) return
		this.started = true

		let config: BridgeConfig
		try {
			config = await this.options.getBridgeConfig()
		} catch (error) {
			this.started = false
			throw error
		}
		if (!this.started) return
		this.userId = config.userId

		const factory = this.options.ioFactory ?? io
		const socket = factory(config.socketBridgeUrl, {
			path: config.socketBridgePath || "/bridge/socket.io",
			transports: ["websocket", "polling"],
			// Re-mint the short-lived token on every (re)connect attempt.
			auth: async (cb: (data: Record<string, unknown>) => void) => {
				try {
					const fresh = await this.options.getBridgeConfig()
					if (!this.started || this.socket !== socket) {
						cb({})
						return
					}
					this.userId = fresh.userId
					cb({ token: fresh.token })
				} catch (error) {
					this.log(
						"failed to refresh bridge config for reconnect:",
						error instanceof Error ? error.message : String(error),
					)
					cb({})
				}
			},
		})
		this.socket = socket
		this.setStatus("connecting", true)

		socket.on("connect", () => {
			this.setStatus("connected")
			this.reconnectAttempt = 0
			this.refusedRetry = 0
			this.rearmRetry = 0
			this.clearRefusedRetry()
			this.clearRearm()
			this.log("connected", socket.id)
			this.register()
			this.startHeartbeat()
			void this.replayLiveTasks(socket)
		})
		socket.on("disconnect", (reason: string) => {
			this.stopHeartbeat()
			this.log("disconnected", reason)
			// socket.io retries a transport drop by itself (`active` stays true);
			// a server or client disconnect it does not.
			this.setStatus(socket.active ? "connecting" : "offline")
		})
		socket.on("connect_error", (err: Error) => {
			// Auth-shaped failures (token rejected, expired) have distinctive messages;
			// surface the type so the user can tell auth issues from network issues.
			this.setStatus("offline")
			const msg = err?.message ?? String(err)
			const isAuthShaped = /token|auth|unauthorized|401|403/i.test(msg)
			this.log("connect_error:", msg, isAuthShaped ? "(auth)" : "(network/server)")
			// A handshake the server refused (for example a token that expired while
			// the server restarted) leaves the socket inactive: socket.io-client does
			// not reconnect it by itself. Reconnect by hand; the `auth` callback then
			// fetches a fresh token. Transport errors keep `active` true because the
			// manager is already retrying them.
			if (!socket.active) this.scheduleRefusedRetry(socket)
		})
		socket.on(TaskSocketEvents.RELAYED_COMMAND, (data: unknown) => void this.onRelayedCommand(data))
		socket.on(ExtensionSocketEvents.RELAYED_COMMAND, (data: unknown) => void this.onRelayedCommand(data))

		// Manager-level reconnection events: socket.io reconnect-loops silently
		// on repeated auth failures. Log with throttling so a long outage doesn't
		// spam the output channel — log attempt 1, then every 5th.
		const manager = socket.io
		manager.on("reconnect_attempt", (attempt: number) => {
			this.reconnectAttempt = attempt
			if (attempt === 1 || attempt % 5 === 0) {
				this.log(`reconnect attempt #${attempt}`)
			}
		})
		manager.on("reconnect_failed", () => {
			this.setStatus("offline")
			const rearm = this.options.reconnectRearmDelayMs ?? 0
			if (rearm > 0) {
				// The manager exhausted its reconnection attempts and the socket
				// is dead. Re-arm it: after `reconnectRearmDelayMs` we call
				// `connect()` again, which restarts the manager's reconnect
				// cycle (with a fresh bridge token via the `auth` callback).
				this.log("reconnect failed — re-arming the connector")
				this.scheduleRearm(socket, rearm)
			} else {
				this.log("reconnect failed — giving up; remote control is offline")
			}
		})

		this.subscribeToBus()
	}

	async stop(): Promise<void> {
		if (!this.started) return
		this.started = false
		this.clearRefusedRetry()
		this.clearRearm()
		this.stopHeartbeat()
		this.unsubscribeFromBus()
		this.sendHeldPartials()
		if (this.socket) {
			try {
				this.socket.emit(ExtensionSocketEvents.UNREGISTER, {})
			} catch {
				// best-effort
			}
			// Clean up manager-level reconnection listeners we registered.
			try {
				this.socket.io.removeAllListeners()
			} catch {
				// best-effort — manager may already be torn down
			}
			this.socket.removeAllListeners()
			this.socket.disconnect()
			this.socket = null
		}
		this.userId = null
	}

	private scheduleRefusedRetry(socket: Socket) {
		if (!this.started || this.refusedRetryTimer) return
		const delay = bridgeRetryDelayMs(this.refusedRetry++, this.options.random)
		this.log(`server refused the connection; retrying in ${Math.round(delay / 1000)} s`)
		this.refusedRetryTimer = setTimeout(() => {
			this.refusedRetryTimer = null
			if (this.started && this.socket === socket && !socket.connected) socket.connect()
		}, delay)
	}

	private clearRefusedRetry() {
		if (this.refusedRetryTimer) {
			clearTimeout(this.refusedRetryTimer)
			this.refusedRetryTimer = null
		}
	}

	/** One `reconnect_failed` → one scheduled `connect()`; a pending re-arm is not doubled (R11). */
	private scheduleRearm(socket: Socket, firstDelayMs: number) {
		if (!this.started || this.rearmTimer) return
		const delay =
			this.rearmRetry === 0 ? firstDelayMs : bridgeRetryDelayMs(this.rearmRetry - 1, this.options.random)
		this.log(`re-arming reconnect in ${Math.round(delay / 1000)} s`)
		this.rearmTimer = setTimeout(() => {
			this.rearmTimer = null
			if (this.started && this.socket === socket && !socket.connected) {
				// If this re-arm also fails, the next `reconnect_failed` backs off exponentially.
				this.rearmRetry++
				socket.connect()
			} else {
				this.rearmRetry = 0
			}
		}, delay)
	}

	private clearRearm() {
		if (this.rearmTimer) {
			clearTimeout(this.rearmTimer)
			this.rearmTimer = null
		}
	}

	// --- extension → server -------------------------------------------------

	private register() {
		if (!this.socket || !this.userId) return
		this.socket.emit(ExtensionSocketEvents.REGISTER, {
			userId: this.userId,
			workspacePath: this.options.workspacePath,
			repositoryUrl:
				typeof this.options.repositoryUrl === "string"
					? redactSecrets(this.options.repositoryUrl, this.options.secretValues())
					: this.options.repositoryUrl,
			clientKind: this.options.clientKind,
			lastHeartbeat: Date.now(),
		})
	}

	/**
	 * Sends every live task's messages so far, then its state. Events emitted
	 * before the socket existed (a task started before the cloud connected, as
	 * `tumble -p` always does) or lost on a dead connection never reached the
	 * server. The server upserts a message by (task, ts) and only lets it grow,
	 * so a message it already has is a no-op. One message at a time, each
	 * waiting for its ack: the server drops an account's events past a small
	 * in-flight bound, and a long history sent at once would cross it. A task
	 * whose ack times out stops there; the next task is still replayed.
	 */
	private async replayLiveTasks(socket: Socket) {
		const run = ++this.replayRun
		const current = () => run === this.replayRun && this.socket === socket && socket.connected
		for (const { taskId, messages } of this.options.liveTasks()) {
			try {
				for (const message of [...messages]) {
					if (!current()) return
					await socket
						.timeout(REPLAY_ACK_TIMEOUT_MS)
						.emitWithAck(
							TaskSocketEvents.EVENT,
							this.taskEvent(this.messageEvent(taskId, "created", message)),
						)
				}
				if (!current()) return
				await this.pushInstanceState(taskId)
			} catch (error) {
				this.log(`replay of task ${taskId} stopped:`, error instanceof Error ? error.message : String(error))
			}
		}
	}

	private startHeartbeat() {
		this.stopHeartbeat()
		this.heartbeat = setInterval(() => {
			this.socket?.emit(ExtensionSocketEvents.HEARTBEAT, {})
		}, HEARTBEAT_INTERVAL_MS)
	}

	private stopHeartbeat() {
		if (this.heartbeat) {
			clearInterval(this.heartbeat)
			this.heartbeat = null
		}
	}

	private subscribeToBus() {
		const onMessage: BusListener = (...args) => {
			const payload = args[0] as { taskId: string; action?: string; message: { ts: number; partial?: boolean } }
			this.onTaskMessage(payload.taskId, payload.action ?? "", payload.message)
		}
		const onState: BusListener = (...args) => void this.pushInstanceState(args[0] as string)
		const onSubtaskTree: BusListener = (...args) => this.onSubtaskTreeEvent(args[0])

		this.add(TumbleCodeEventName.Message, onMessage)
		this.add(TumbleCodeEventName.TaskModeSwitched, onState)
		this.add(TumbleCodeEventName.TaskTokenUsageUpdated, onState)
		this.add(TumbleCodeEventName.TaskAskResponded, onState)
		this.add(TumbleCodeEventName.TaskInteractive, onState)
		this.add(TaskBridgeEventName.SubtaskTree, onSubtaskTree)
		// Terminal/idle transitions flip isRunning false; without these the cockpit
		// would keep showing Stop after a running task finishes.
		this.add(TumbleCodeEventName.TaskIdle, onState)
		this.add(TumbleCodeEventName.TaskResumable, onState)
		this.add(TumbleCodeEventName.TaskCompleted, onState)
		this.add(TumbleCodeEventName.TaskAborted, onState)
	}

	private add(event: string, listener: BusListener) {
		this.options.events.on(event, listener)
		this.listeners.push([event, listener])
	}

	private unsubscribeFromBus() {
		for (const [event, listener] of this.listeners) {
			this.options.events.off(event, listener)
		}
		this.listeners.length = 0
	}

	/**
	 * Sends a task message, holding back an update of a streaming one (see
	 * {@link PARTIAL_SEND_INTERVAL_MS}). Any other message first sends what is
	 * held, so the server gets the messages in order; a held revision of the
	 * same message is dropped, this one replaces it.
	 */
	private onTaskMessage(taskId: string, action: string, message: { ts: number; partial?: boolean }) {
		const key = `${taskId}:${message.ts}`
		const event = this.messageEvent(taskId, action, message)
		if (action === "updated" && message.partial === true) {
			this.heldPartials.set(key, event)
			this.partialTimer ??= setTimeout(() => this.sendHeldPartials(), PARTIAL_SEND_INTERVAL_MS)
			return
		}
		this.heldPartials.delete(key)
		this.sendHeldPartials()
		this.emitTaskEvent(event)
	}

	private sendHeldPartials() {
		if (this.partialTimer) {
			clearTimeout(this.partialTimer)
			this.partialTimer = null
		}
		for (const event of this.heldPartials.values()) {
			this.emitTaskEvent(event)
		}
		this.heldPartials.clear()
	}

	private async pushInstanceState(taskId: string) {
		if (!this.socket || !taskId) return
		try {
			const state = await this.options.snapshot(taskId)
			if (!state) return
			this.emitTaskEvent({
				type: TaskBridgeEventName.InstanceState,
				taskId,
				...state,
			})
		} catch (error) {
			this.log("snapshot failed", error)
		}
	}

	private messageEvent(taskId: string, action: string, message: unknown): Record<string, unknown> {
		return {
			type: TaskBridgeEventName.Message,
			taskId,
			action,
			message,
			// Stamp this window's worktree root on the event so the backend
			// attributes the task to the project it actually ran in, instead of
			// the user-keyed registry singleton (wrong with multiple windows).
			workspacePath: this.options.workspacePath,
		}
	}

	private onSubtaskTreeEvent(raw: unknown) {
		if (!this.socket || !raw || typeof raw !== "object") return
		const candidate = { ...(raw as Record<string, unknown>), type: TaskBridgeEventName.SubtaskTree }
		const parsed = taskBridgeSubtaskTreeEventSchema.safeParse(candidate)
		if (!parsed.success) {
			this.log("dropped malformed subtask_tree event", parsed.error?.message)
			return
		}
		this.emitTaskEvent(parsed.data as unknown as Record<string, unknown>)
	}

	private taskEvent(event: Record<string, unknown>) {
		return redactSecrets(event, this.options.secretValues())
	}

	private emitTaskEvent(event: Record<string, unknown>) {
		this.socket?.emit(TaskSocketEvents.EVENT, this.taskEvent(event))
	}

	// --- server → extension -------------------------------------------------

	private async onRelayedCommand(data: unknown) {
		const parsed = taskBridgeCommandSchema.safeParse(data)
		if (!parsed.success) {
			this.log("dropped malformed command", parsed.error?.message)
			return
		}
		const command: TaskBridgeCommand = parsed.data
		try {
			await dispatchBridgeCommand(command, this.options.provider)
		} catch (error) {
			this.log("command dispatch failed", command.type, error)
		}
		// A Stop for a task this window no longer runs changes nothing here, so
		// no task event would correct the server's stale "running": say it now.
		if (command.type === TaskBridgeCommandName.StopTask) {
			await this.pushInstanceState(command.taskId)
		}
	}
}
