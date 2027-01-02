/**
 * JsonEventEmitter - Handles structured JSON output for the CLI
 *
 * This class transforms internal CLI events (ClineMessage, state changes, etc.)
 * into structured JSON events and outputs them to stdout.
 *
 * Supports two output modes:
 * - "stream-json": NDJSON format (one JSON object per line) for real-time streaming
 * - "json": Single JSON object at the end with accumulated events
 *
 * Schema is optimized for efficiency with high message volume:
 * - Minimal fields per event
 * - No redundant wrappers
 * - `done` flag instead of partial:false
 *
 * It reads the client's `delivery` events (D11): every message that is new or
 * changed, once, keyed by the message's ts (the event id). A message that is
 * not the last one of the state push that brings it is emitted too, and a
 * resumed task's history is not emitted at all.
 */

import type { ClineMessage } from "@tumble-code/types"

import type { JsonEvent, JsonEventCost, JsonFinalOutput } from "@/types/json-events.js"

import type { ExtensionClient } from "./extension-client.js"
import type { AgentStateChangeEvent, TaskCompletedEvent } from "./events.js"
import type { MessageDelivery } from "./transcript-deliveries.js"
import { AgentLoopState } from "./agent-state.js"
import { JsonDeltaTracker } from "./json-delta-tracker.js"

/**
 * Options for JsonEventEmitter.
 */
export interface JsonEventEmitterOptions {
	/** Output mode: "json" or "stream-json" */
	mode: "json" | "stream-json"
	/** Output stream (defaults to process.stdout) */
	stdout?: NodeJS.WriteStream
}

/**
 * Parse tool information from a ClineMessage text field.
 * Tool messages are JSON with a `tool` field containing the tool name.
 */
function parseToolInfo(text: string | undefined): { name: string; input: Record<string, unknown> } | null {
	if (!text) return null
	try {
		const parsed = JSON.parse(text)
		return parsed.tool ? { name: parsed.tool, input: parsed } : null
	} catch {
		return null
	}
}

/** Lightweight cost record retained per cost-bearing message instead of the full ClineMessage (PERF-W12). */
interface CostEntry {
	ts: number
	cost?: number
	tokensIn?: number
	tokensOut?: number
	cacheWrites?: number
	cacheReads?: number
}

/**
 * Upper bound on `seenMessageIds` within a single long-running task (FIFO eviction).
 * Trade-off: above 10k messages in one task, evicted oldest IDs rely on
 * `DeliveryReader` to suppress pure replays rather than this set.
 */
const MAX_SEEN_MESSAGE_IDS = 10_000

function isBrokenPipeError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null | undefined)?.code
	return code === "EPIPE" || code === "ERR_STREAM_DESTROYED"
}

/** The messages that carry the price of a task (as counted by consolidateTokenUsage). */
function isCostMessage(msg: ClineMessage): boolean {
	return msg.type === "say" && (msg.say === "api_req_started" || msg.say === "condense_context")
}

function toCostEntry(msg: ClineMessage): CostEntry {
	if (msg.say === "condense_context") {
		const cost = msg.contextCondense?.cost
		return typeof cost === "number" ? { ts: msg.ts, cost } : { ts: msg.ts }
	}
	if (!msg.text) {
		return { ts: msg.ts }
	}
	try {
		const parsed = JSON.parse(msg.text) as Record<string, unknown> | null
		if (!parsed || typeof parsed !== "object") {
			return { ts: msg.ts }
		}
		return {
			ts: msg.ts,
			...(typeof parsed.cost === "number" ? { cost: parsed.cost } : {}),
			...(typeof parsed.tokensIn === "number" ? { tokensIn: parsed.tokensIn } : {}),
			...(typeof parsed.tokensOut === "number" ? { tokensOut: parsed.tokensOut } : {}),
			...(typeof parsed.cacheWrites === "number" ? { cacheWrites: parsed.cacheWrites } : {}),
			...(typeof parsed.cacheReads === "number" ? { cacheReads: parsed.cacheReads } : {}),
		}
	} catch {
		return { ts: msg.ts }
	}
}

/**
 * The cost of the whole task: every API request (and context condensing),
 * matching `consolidateTokenUsage`. Undefined while no request has reported a price.
 */
function computeTaskCost(entries: Iterable<CostEntry>): JsonEventCost | undefined {
	let hasCost = false
	let totalCost = 0
	let inputTokens = 0
	let outputTokens = 0
	let cacheWrites: number | undefined
	let cacheReads: number | undefined

	for (const entry of entries) {
		if (typeof entry.cost === "number") {
			hasCost = true
			totalCost += entry.cost
		}
		if (typeof entry.tokensIn === "number") {
			inputTokens += entry.tokensIn
		}
		if (typeof entry.tokensOut === "number") {
			outputTokens += entry.tokensOut
		}
		if (typeof entry.cacheWrites === "number") {
			cacheWrites = (cacheWrites ?? 0) + entry.cacheWrites
		}
		if (typeof entry.cacheReads === "number") {
			cacheReads = (cacheReads ?? 0) + entry.cacheReads
		}
	}

	if (!hasCost) {
		return undefined
	}

	return {
		totalCost,
		inputTokens,
		outputTokens,
		cacheWrites,
		cacheReads,
	}
}

/** Internal events that should not be emitted */
const SKIP_SAY_TYPES = new Set([
	"api_req_finished",
	"api_req_retried",
	"api_req_retry_delayed",
	"api_req_rate_limit_wait",
	"api_req_deleted",
	"checkpoint_saved",
	"condense_context",
	"condense_context_error",
	"sliding_window_truncation",
])

/** Key offset for reasoning content to avoid collision with text content delta tracking */
const REASONING_KEY_OFFSET = 1_000_000_000

type ToolUse = NonNullable<JsonEvent["tool_use"]>

/**
 * The `tool_use` of each kind of tool ask: for a streamed snapshot (with its
 * delta) and for the complete message.
 */
const TOOL_USE_KINDS: Record<
	"tool" | "command" | "mcp",
	{ streamed: (delta: string, text: string | undefined) => ToolUse; complete: (text: string | undefined) => ToolUse }
> = {
	command: {
		streamed: (delta) => ({ name: "execute_command", input: { command: delta } }),
		complete: (text) => ({ name: "execute_command", input: { command: text } }),
	},
	mcp: {
		streamed: () => ({ name: "mcp_server" }),
		complete: (text) => ({ name: "mcp_server", input: { raw: text } }),
	},
	tool: {
		streamed: (_delta, text) => ({ name: parseToolInfo(text)?.name ?? "unknown_tool" }),
		complete: (text) => parseToolInfo(text) ?? { name: "unknown_tool", input: { raw: text } },
	},
}

export class JsonEventEmitter {
	private mode: "json" | "stream-json"
	private stdout: NodeJS.WriteStream
	private events: JsonEvent[] = []
	private unsubscribers: (() => void)[] = []
	private pendingWrites = new Set<Promise<void>>()
	private stdoutClosed = false
	private stdoutErrorAttached = false
	private stdoutError: Error | null = null
	private drainPromise: Promise<void> | null = null
	private closeDrain: (() => void) | null = null
	private readonly onStdoutError = (error: NodeJS.ErrnoException): void => {
		if (isBrokenPipeError(error)) {
			this.stdoutClosed = true
			this.closeDrain?.()
			return
		}
		this.stdoutError ??= error
		this.closeDrain?.()
	}
	/**
	 * Lightweight cost summary of each cost-bearing message, keyed by ts. The
	 * extension writes a request's price into its api_req_started message in
	 * place, after the message was first sent.
	 */
	private costMessages = new Map<number, CostEntry>()
	private client: ExtensionClient | undefined
	private seenMessageIds = new Set<number>()
	private readonly deltas = new JsonDeltaTracker()
	// Track the currently active execute_command tool_use id for command_output correlation.
	private activeCommandToolUseId: number | undefined
	// Track the completion result content
	private completionResultContent: string | undefined
	// Track the latest assistant text as a fallback for result.content.
	private lastAssistantText: string | undefined
	// The first non-partial "say:text" per task is the echoed user prompt.
	private expectPromptEchoAsUser = true

	constructor(options: JsonEventEmitterOptions) {
		this.mode = options.mode
		this.stdout = options.stdout ?? process.stdout
	}

	/**
	 * Attach to an ExtensionClient and subscribe to its events.
	 */
	attachToClient(client: ExtensionClient): void {
		this.client = client

		// Subscribe to message events
		const unsubDelivery = client.on("delivery", (delivery) => this.handleDelivery(delivery))
		const unsubStateChange = client.on("stateChange", (event) => this.handleStateChange(event))
		const unsubTaskCompleted = client.on("taskCompleted", (event) => this.handleTaskCompleted(event))
		const unsubError = client.on("error", (error) => this.handleError(error))

		this.unsubscribers.push(unsubDelivery, unsubStateChange, unsubTaskCompleted, unsubError)

		// Emit init event
		this.emitEvent({
			type: "system",
			subtype: "init",
			content: "Task started",
			schemaVersion: 1,
			protocol: "roo-cli-stream",
		})
	}

	private handleStateChange(event: AgentStateChangeEvent): void {
		// Only treat the next say:text as a prompt echo when a new task starts.
		// Note: `MessageProcessor.handleMessageUpdated` emits deliveries BEFORE
		// `stateChange`, so clearing on `NO_TASK -> !NO_TASK` would wipe the
		// task's initial message IDs and costs. Clear on leaving a task instead.
		if (
			event.previousState.state === AgentLoopState.NO_TASK &&
			event.currentState.state !== AgentLoopState.NO_TASK
		) {
			this.expectPromptEchoAsUser = true
		}

		if (
			event.previousState.state !== AgentLoopState.NO_TASK &&
			event.currentState.state === AgentLoopState.NO_TASK
		) {
			this.seenMessageIds.clear()
			this.costMessages.clear()
			this.deltas.reset()
		}
	}

	private markMessageSeen(ts: number): void {
		if (this.seenMessageIds.has(ts)) {
			return
		}
		if (this.seenMessageIds.size >= MAX_SEEN_MESSAGE_IDS) {
			const oldest = this.seenMessageIds.values().next().value
			if (oldest !== undefined) {
				this.seenMessageIds.delete(oldest)
			}
		}
		this.seenMessageIds.add(ts)
	}

	/**
	 * Detach from the client and clean up subscriptions.
	 */
	detach(): void {
		for (const unsub of this.unsubscribers) {
			unsub()
		}
		this.unsubscribers = []
		this.deltas.reset()
		if (this.stdoutErrorAttached) {
			this.stdout.off("error", this.onStdoutError)
			this.stdoutErrorAttached = false
		}
	}

	private emitCommandOutputEvent(commandId: number, fullOutput: string | undefined, isDone: boolean): void {
		const event: JsonEvent = {
			type: "tool_result",
			id: commandId,
			subtype: "command",
			tool_result: { name: "execute_command" },
		}

		if (this.mode === "stream-json") {
			const outputDelta = this.deltas.commandOutputDelta(commandId, fullOutput)

			// Suppress empty partial updates that carry no delta.
			if (!isDone && outputDelta === null) {
				return
			}

			if (outputDelta !== null && outputDelta.length > 0) {
				event.tool_result = { name: "execute_command", output: outputDelta }
			}
		} else {
			event.tool_result = { name: "execute_command", output: fullOutput }
		}

		if (isDone) {
			event.done = true
			this.deltas.clearCommandOutput(commandId)
			if (this.activeCommandToolUseId === commandId) {
				this.activeCommandToolUseId = undefined
			}
		}

		this.emitEvent(event)
	}

	/**
	 * Get content to send for a message: the delta for a streaming partial
	 * (only stream-json mode gets partials, see handleMessage), else the full text.
	 */
	private getContentToSend(msgId: number, text: string | undefined, isPartial: boolean): string | null {
		return isPartial ? this.deltas.textDelta(msgId, text) : (text ?? null)
	}

	/**
	 * Emit a text event for `text`, streamed under `key`; a streaming partial
	 * that adds nothing emits nothing.
	 */
	private emitStreamedText(
		type: "assistant" | "thinking",
		msg: ClineMessage,
		key: number,
		text: string | undefined,
		subtype?: string,
	): void {
		const content = this.getContentToSend(key, text, msg.partial ?? false)

		if (msg.partial && content === null) {
			return
		}

		this.emitEvent(this.buildTextEvent(type, msg.ts, content, !msg.partial, subtype))
	}

	/** The completion text, reported in the result event when the task completes. */
	private rememberCompletion(msg: ClineMessage): void {
		if (msg.text && !msg.partial) {
			this.completionResultContent = msg.text
		}
	}

	/**
	 * Build a base event with optional done flag.
	 */
	private buildTextEvent(
		type: "assistant" | "thinking" | "user",
		id: number,
		content: string | null,
		isDone: boolean,
		subtype?: string,
	): JsonEvent {
		const event: JsonEvent = { type, id }

		if (content !== null) {
			event.content = content
		}

		if (subtype) {
			event.subtype = subtype
		}

		if (isDone) {
			event.done = true
		}

		return event
	}

	/**
	 * Handle one delivery of the client's event stream.
	 */
	private handleDelivery(delivery: MessageDelivery): void {
		if (delivery.history) {
			// A resumed task's history happened before this run: nothing of it
			// is emitted (its cost still counts, through getTaskCost). The task
			// is not new, so no prompt echo follows either: its next say:text
			// is the model's.
			if (isCostMessage(delivery.message)) {
				this.costMessages.set(delivery.message.ts, toCostEntry(delivery.message))
			}
			this.expectPromptEchoAsUser = false
			return
		}

		this.handleMessage(delivery.message)
	}

	/**
	 * Handle a ClineMessage and emit the appropriate JSON event.
	 */
	private handleMessage(msg: ClineMessage): void {
		const isDone = !msg.partial

		// Before the duplicate filter below: a request's cost arrives as an
		// update of a message that was already seen complete.
		if (isCostMessage(msg)) {
			this.costMessages.set(msg.ts, toCostEntry(msg))
		}

		// In json mode, only emit complete (non-partial) messages
		if (this.mode === "json" && msg.partial) {
			return
		}

		// Skip duplicate complete messages
		if (isDone && this.seenMessageIds.has(msg.ts)) {
			return
		}

		if (isDone) {
			this.markMessageSeen(msg.ts)
			this.deltas.clearMessage(msg.ts)
		}

		if (msg.type === "say" && msg.say) {
			const contentToSend = this.getContentToSend(msg.ts, msg.text, msg.partial ?? false)

			// Skip if no new content for streaming partial messages
			if (msg.partial && contentToSend === null) {
				return
			}

			this.handleSayMessage(msg, contentToSend, isDone)
		}

		if (msg.type === "ask" && msg.ask) {
			this.handleAskMessage(msg)
		}
	}

	/**
	 * Handle "say" type messages.
	 */
	private handleSayMessage(msg: ClineMessage, contentToSend: string | null, isDone: boolean): void {
		switch (msg.say) {
			case "text":
				if (this.expectPromptEchoAsUser) {
					this.emitEvent(this.buildTextEvent("user", msg.ts, contentToSend, isDone))
					if (isDone) {
						this.expectPromptEchoAsUser = false
					}
				} else {
					this.emitEvent(this.buildTextEvent("assistant", msg.ts, contentToSend, isDone))
					if (msg.text) {
						this.lastAssistantText = msg.text
					}
				}
				break

			case "reasoning":
				this.handleReasoningMessage(msg)
				break

			case "error":
				this.emitEvent({ type: "error", id: msg.ts, content: contentToSend ?? undefined })
				break

			case "command_output":
				this.handleCommandOutputMessage(msg, isDone)
				break

			case "user_feedback":
			case "user_feedback_diff":
				this.emitEvent(this.buildTextEvent("user", msg.ts, contentToSend, isDone))
				if (isDone) {
					this.expectPromptEchoAsUser = false
				}
				break

			case "api_req_started":
				// Counted by getTaskCost().
				break

			case "mcp_server_response":
				this.emitEvent({
					type: "tool_result",
					subtype: "mcp",
					tool_result: { name: "mcp_server", output: msg.text },
				})
				break

			case "completion_result":
				this.rememberCompletion(msg)
				break

			default:
				if (SKIP_SAY_TYPES.has(msg.say!)) {
					break
				}
				if (msg.text) {
					this.emitEvent(this.buildTextEvent("assistant", msg.ts, contentToSend, isDone, msg.say))
				}
				break
		}
	}

	/**
	 * Handle reasoning/thinking messages with separate delta tracking.
	 */
	private handleReasoningMessage(msg: ClineMessage): void {
		const reasoningKey = msg.ts + REASONING_KEY_OFFSET

		this.emitStreamedText("thinking", msg, reasoningKey, msg.reasoning || msg.text)

		if (!msg.partial) {
			this.deltas.clearText(reasoningKey)
		}
	}

	/**
	 * Handle "ask" type messages.
	 */
	private handleAskMessage(msg: ClineMessage): void {
		switch (msg.ask) {
			case "tool":
				this.handleToolUseAsk(msg, "tool")
				break

			case "command":
				this.handleToolUseAsk(msg, "command")
				break

			case "use_mcp_server":
				this.handleToolUseAsk(msg, "mcp")
				break

			case "followup":
				this.emitStreamedText("assistant", msg, msg.ts, msg.text, "followup")
				break

			case "command_output":
				// Handled in say type
				break

			case "completion_result":
				this.rememberCompletion(msg)
				break

			default:
				if (msg.text) {
					this.emitStreamedText("assistant", msg, msg.ts, msg.text, msg.ask)
				}
				break
		}
	}

	private handleToolUseAsk(msg: ClineMessage, subtype: "tool" | "command" | "mcp"): void {
		const kind = TOOL_USE_KINDS[subtype]

		if (subtype === "command") {
			this.activeCommandToolUseId = msg.ts
		}

		// Only stream-json mode gets partials (see handleMessage).
		if (msg.partial) {
			const delta = this.deltas.structuredDelta(msg.ts, msg.text)
			if (delta === null) {
				return
			}

			this.emitEvent({
				type: "tool_use",
				id: msg.ts,
				subtype,
				content: delta,
				tool_use: kind.streamed(delta, msg.text),
			})
			return
		}

		this.emitEvent({ type: "tool_use", id: msg.ts, subtype, tool_use: kind.complete(msg.text), done: true })
	}

	/** Command output is reported under the id of the execute_command tool use that started it. */
	private handleCommandOutputMessage(msg: ClineMessage, isDone: boolean): void {
		this.emitCommandOutputEvent(this.activeCommandToolUseId ?? msg.ts, msg.text, isDone)
	}

	/**
	 * Handle task completion and emit result event.
	 */
	private handleTaskCompleted(event: TaskCompletedEvent): void {
		// Prefer the completion payload from the current event. If it is empty,
		// fall back to the most recent tracked completion text, then assistant text.
		const resultContent = event.message?.text || this.completionResultContent || this.lastAssistantText

		this.emitEvent({
			type: "result",
			id: event.message?.ts ?? Date.now(),
			content: resultContent,
			done: true,
			success: event.success,
			cost: this.getTaskCost(),
		})

		// Prevent stale completion content from leaking into later turns.
		this.completionResultContent = undefined
		this.lastAssistantText = undefined

		// For "json" mode, output the final accumulated result
		if (this.mode === "json") {
			this.outputFinalResult(event.success, resultContent)
		}
	}

	/**
	 * The cost of the task so far: the messages seen here, updated with the
	 * client's current copy of the task's messages (which holds the prices
	 * written after a message was first sent).
	 */
	private getTaskCost(): JsonEventCost | undefined {
		const byTs = new Map<number, CostEntry>(this.costMessages)
		for (const msg of this.client?.getMessages() ?? []) {
			if (isCostMessage(msg)) {
				byTs.set(msg.ts, toCostEntry(msg))
			}
		}
		return computeTaskCost(byTs.values())
	}

	/**
	 * Handle errors and emit error event.
	 */
	private handleError(error: Error): void {
		this.emitEvent({
			type: "error",
			id: Date.now(),
			content: error.message,
		})
	}

	/**
	 * Emit a JSON event.
	 * For stream-json mode: immediately output to stdout
	 * For json mode: accumulate for final output
	 */
	private emitEvent(event: JsonEvent): void {
		if (this.mode === "stream-json") {
			this.outputLine(event)
		} else {
			this.events.push(event)
		}
	}

	/**
	 * Output a single JSON line (NDJSON format).
	 */
	private outputLine(data: unknown): void {
		this.writeToStdout(JSON.stringify(data) + "\n")
	}

	/**
	 * Output the final accumulated result (for "json" mode).
	 */
	private outputFinalResult(success: boolean, content?: string): void {
		const output: JsonFinalOutput = {
			type: "result",
			success,
			content,
			cost: this.getTaskCost(),
			events: this.events.filter((e) => e.type !== "result"), // Exclude the result event itself
		}

		this.writeToStdout(JSON.stringify(output, null, 2) + "\n")
	}

	private waitForDrain(): Promise<void> {
		if (this.stdoutClosed || this.stdout.destroyed) {
			return Promise.resolve()
		}
		if (!this.drainPromise) {
			this.drainPromise = new Promise<void>((resolve) => {
				const done = () => {
					this.stdout.off("drain", done)
					this.stdout.off("finish", onClosed)
					this.stdout.off("close", onClosed)
					this.stdout.off("error", onError)
					this.drainPromise = null
					this.closeDrain = null
					resolve()
				}
				const onClosed = () => {
					this.stdoutClosed = true
					done()
				}
				const onError = (error: NodeJS.ErrnoException) => {
					if (isBrokenPipeError(error)) {
						this.stdoutClosed = true
					}
					done()
				}
				this.closeDrain = done
				this.stdout.once("drain", done)
				this.stdout.once("finish", onClosed)
				this.stdout.once("close", onClosed)
				this.stdout.once("error", onError)
			})
		}
		return this.drainPromise
	}

	private ensureStdoutErrorListener(): void {
		if (!this.stdoutErrorAttached) {
			this.stdout.on("error", this.onStdoutError)
			this.stdoutErrorAttached = true
		}
	}

	private writeToStdout(content: string): void {
		if (this.stdoutClosed || this.stdout.destroyed) {
			return
		}
		this.ensureStdoutErrorListener()

		let needsDrain = false
		const writePromise = new Promise<void>((resolve, reject) => {
			const onWriteComplete = (error?: Error | null) => {
				if (error) {
					if (isBrokenPipeError(error)) {
						this.stdoutClosed = true
						this.closeDrain?.()
						resolve()
						return
					}
					this.stdoutError ??= error
					this.closeDrain?.()
					reject(error)
					return
				}
				resolve()
			}
			try {
				needsDrain = !this.stdout.write(content, onWriteComplete)
			} catch (error) {
				if (isBrokenPipeError(error)) {
					this.stdoutClosed = true
					this.closeDrain?.()
					resolve()
					return
				}
				this.stdoutError ??= error instanceof Error ? error : new Error(String(error))
				this.closeDrain?.()
				reject(error)
			}
		})

		const tracked = needsDrain
			? Promise.all([writePromise, this.waitForDrain()]).then(() => undefined)
			: writePromise

		this.pendingWrites.add(tracked)

		void tracked
			.catch(() => {
				// Avoid unhandledRejection on fire-and-forget writes; callers
				// awaiting flush() still observe non-EPIPE errors.
			})
			.finally(() => {
				this.pendingWrites.delete(tracked)
			})
	}

	async flush(): Promise<void> {
		while (this.pendingWrites.size > 0) {
			await Promise.all([...this.pendingWrites])
		}
		if (this.stdoutError) {
			const error = this.stdoutError
			this.stdoutError = null
			throw error
		}
	}
}
