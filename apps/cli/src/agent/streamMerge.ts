/**
 * Shared reduction state and stream-merge types for the CLI transcript reducer.
 *
 * `Reduction` is the mutable working copy for one `reduceExtensionMessage` call;
 * `finish()` returns the immutable cursor, updated view and ordered effects.
 */

import type {
	ClineApiReqInfo,
	ClineSay,
	IndexingStatus,
	McpServer,
	ModelRecord,
	ProviderSettings,
	QueuedMessage,
	TodoItem,
	TokenUsage,
} from "@tumble-code/types"

import type { CloudStatus, PendingAsk, TaskHistoryItem, TUIMessage } from "../ui/types.js"
import type { FileResult, ModeResult, SlashCommandResult } from "../ui/components/autocomplete/index.js"
import type { ProfilesState } from "../lib/utils/model-command.js"
import type { McpAskDetails } from "../lib/utils/mcp-ask.js"

/**
 * Say kinds the CLI renders as ONE continuous streaming block.
 *
 * The answer class holds both `text` and `completion_result` because models
 * (GLM especially) repeat the whole answer inside attempt_completion's result,
 * so the two kinds carry the same block under different timestamps.
 */
export type StreamClass = "answer" | "reasoning"

export function streamClassOf(say: ClineSay): StreamClass | undefined {
	if (say === "text" || say === "completion_result") {
		return "answer"
	}

	if (say === "reasoning") {
		return "reasoning"
	}

	return undefined
}

/** The message that currently carries a stream class, and the exact text rendered for it. */
export interface StreamMarker {
	id: string
	text: string
}

/**
 * What the reducer remembers between messages. Nothing here is shown; it is
 * the bookkeeping that turns the core's replays and restarts into one row per
 * message.
 */
export interface TranscriptCursor {
	/**
	 * Ids already rendered or deliberately skipped: a message's ts as a
	 * string, or the id of a reply typed here whose echo arrived.
	 */
	readonly seenMessageIds: ReadonlySet<string>
	/** Whether the first say:text of a new task (the prompt echo) was skipped. */
	readonly firstTextMessageSkipped: boolean
	/**
	 * The message that currently carries each stream class. The core can
	 * continue or finalize a stream under a NEW ts, so the text recognises such
	 * a delivery and the id applies it to the message already on screen.
	 */
	readonly lastStreamed: Readonly<Record<StreamClass, StreamMarker | null>>
	/**
	 * ts of a stream the core restarted under a new ts, mapped to the message
	 * that already carries it, so every later delivery for the restarted ts
	 * lands on that message.
	 */
	readonly mergedStreamIds: ReadonlyMap<string, string>
	/**
	 * The command of the execution that is currently producing output. Set by
	 * `ask: command` and held until the NEXT `ask: command`, deliberately not
	 * consumed by the first output chunk: a message is replaced wholesale when
	 * its finalization arrives, so a command missing from that last delivery is
	 * a command missing from the row.
	 */
	readonly pendingCommand: string | null
	/** Id of the row collecting that execution's output. */
	readonly commandRowId: string | null
	/**
	 * The MCP call the next `say: mcp_server_response` answers. The response
	 * carries only the server's output, so the row takes its server and tool
	 * from the `ask: use_mcp_server` that preceded it.
	 */
	readonly pendingMcp: McpAskDetails | undefined
	/**
	 * Timestamp of the latest `api_req_started` whose metrics were emitted via
	 * `setLastApiReqInfo`, so a replayed older message never overwrites newer
	 * metrics.
	 */
	readonly lastApiReqInfoTs: number | null
}

export function createTranscriptCursor(): TranscriptCursor {
	return {
		seenMessageIds: new Set(),
		firstTextMessageSkipped: false,
		lastStreamed: { answer: null, reasoning: null },
		mergedStreamIds: new Map(),
		pendingCommand: null,
		commandRowId: null,
		pendingMcp: undefined,
		lastApiReqInfoTs: null,
	}
}

/**
 * Forget the current task (/new, /clear, switching to another task).
 *
 * Nothing carries over: the last streamed markers used to survive, so a new
 * task whose first answer repeated the old task's last answer was dropped as
 * a duplicate, and a pending MCP call could name the response of the next
 * task's server.
 */
export function resetTranscriptCursor(): TranscriptCursor {
	return createTranscriptCursor()
}

/** What the reducer reads from the transcript it writes into. */
export interface TranscriptView {
	readonly messages: readonly TUIMessage[]
	readonly isLoading: boolean
	readonly isResumingTask: boolean
	readonly currentTodos: readonly TodoItem[]
}

export type RouterModelsUpdate = Record<string, ModelRecord>

/** One change to the transcript (or to the state around it), in store action terms. */
export type TranscriptEffect =
	| { type: "addMessage"; message: TUIMessage }
	| { type: "setPendingAsk"; ask: PendingAsk }
	| { type: "setComplete"; complete: boolean }
	| { type: "setLoading"; loading: boolean }
	| { type: "setHasStartedTask"; started: boolean }
	| { type: "setIsResumingTask"; resuming: boolean }
	| { type: "markStepStarted"; ts: number }
	| { type: "markStepCounted"; ts: number }
	| { type: "setLastApiReqInfo"; info: ClineApiReqInfo | null }
	| { type: "setTodos"; todos: TodoItem[] }
	| { type: "setTokenUsage"; usage: TokenUsage }
	| { type: "setMcpServers"; servers: McpServer[] }
	| { type: "setCurrentMode"; mode: string }
	| { type: "setApiConfiguration"; config: ProviderSettings }
	| { type: "setTaskHistory"; history: TaskHistoryItem[] }
	| { type: "setFileSearchResults"; results: FileResult[] }
	| { type: "setAllSlashCommands"; commands: SlashCommandResult[] }
	| { type: "setAvailableModes"; modes: ModeResult[] }
	| { type: "setRouterModels"; models: RouterModelsUpdate }
	| { type: "setCloudStatus"; status: CloudStatus }
	| { type: "setCodeIndexStatus"; status: IndexingStatus }
	| { type: "setProfiles"; profiles: ProfilesState }
	| { type: "setMessageQueue"; queue: QueuedMessage[] }

export interface TranscriptReduceOptions {
	/** Auto-approve mode: asks other than followup and api_req_failed are printed, not asked. */
	nonInteractive: boolean
}

export interface TranscriptReduction {
	cursor: TranscriptCursor
	/** The view after the effects, as the store will hold it once its debounce has flushed. */
	view: TranscriptView
	effects: TranscriptEffect[]
}

/** Merge a partial delivery into an existing row, or replace it wholesale when final. */
function mergeMessageUpdate(existing: TUIMessage, message: TUIMessage): TUIMessage {
	return message.partial
		? {
				...existing,
				content: message.content,
				partial: true,
				...(message.toolData ? { toolData: message.toolData } : {}),
			}
		: message
}

/**
 * Apply an `addMessage` to a message list the way the TUI store ends up
 * holding it: a new id is appended, a final delivery replaces the message, and
 * a partial delivery for an existing message updates only its content, its
 * partial flag and (when present) its tool data. The store applies that last
 * case after a 150 ms debounce; the reducer only reads the partial flag and
 * the identity of such a message, which the debounce never changes.
 */
export function applyAddMessage(messages: readonly TUIMessage[], message: TUIMessage): TUIMessage[] {
	const index = messages.findIndex((m) => m.id === message.id)

	if (index === -1) {
		return [...messages, message]
	}

	const updated = [...messages]
	updated[index] = mergeMessageUpdate(messages[index]!, message)

	return updated
}

/** Mutable working copy of one reduction; `finish` hands out the immutable result. */
export class Reduction {
	private seen: Set<string>
	private seenCopied = false
	private merged: Map<string, string>
	private mergedCopied = false

	firstTextMessageSkipped: boolean
	lastStreamed: Record<StreamClass, StreamMarker | null>
	pendingCommand: string | null
	commandRowId: string | null
	pendingMcp: McpAskDetails | undefined
	lastApiReqInfoTs: number | null

	messages: readonly TUIMessage[]
	private messagesCopied = false
	/**
	 * Position of each message by id, built on first use. Every state push
	 * replays the whole transcript, so a linear search per delivery made one
	 * push quadratic. Rows are only appended or replaced, never moved.
	 */
	private positions: Map<string, number> | undefined
	isLoading: boolean
	isResumingTask: boolean
	currentTodos: readonly TodoItem[]

	readonly effects: TranscriptEffect[] = []

	constructor(
		cursor: TranscriptCursor,
		view: TranscriptView,
		readonly options: TranscriptReduceOptions,
	) {
		this.seen = cursor.seenMessageIds as Set<string>
		this.merged = cursor.mergedStreamIds as Map<string, string>
		this.firstTextMessageSkipped = cursor.firstTextMessageSkipped
		this.lastStreamed = { ...cursor.lastStreamed }
		this.pendingCommand = cursor.pendingCommand
		this.commandRowId = cursor.commandRowId
		this.pendingMcp = cursor.pendingMcp
		this.lastApiReqInfoTs = cursor.lastApiReqInfoTs

		this.messages = view.messages
		this.isLoading = view.isLoading
		this.isResumingTask = view.isResumingTask
		this.currentTodos = view.currentTodos
	}

	hasSeen(id: string): boolean {
		return this.seen.has(id)
	}

	markSeen(id: string): void {
		if (this.seen.has(id)) {
			return
		}

		if (!this.seenCopied) {
			this.seen = new Set(this.seen)
			this.seenCopied = true
		}

		this.seen.add(id)
	}

	mergedTarget(id: string): string | undefined {
		return this.merged.get(id)
	}

	mergeInto(id: string, target: string): void {
		if (!this.mergedCopied) {
			this.merged = new Map(this.merged)
			this.mergedCopied = true
		}

		this.merged.set(id, target)
	}

	private positionOf(id: string): number | undefined {
		this.positions ??= new Map(this.messages.map((m, index) => [m.id, index]))
		return this.positions.get(id)
	}

	findMessage(id: string): TUIMessage | undefined {
		const index = this.positionOf(id)
		return index === undefined ? undefined : this.messages[index]
	}

	/**
	 * Append or replace a message in O(1) amortized time using a copy-on-write
	 * working array and the cached `positions` map (PERF-W7).
	 */
	addMessage(message: TUIMessage): void {
		const index = this.positionOf(message.id)
		if (!this.messagesCopied) {
			this.messages = [...this.messages]
			this.messagesCopied = true
		}
		const working = this.messages as TUIMessage[]
		if (index === undefined) {
			this.positions!.set(message.id, working.length)
			working.push(message)
		} else {
			working[index] = mergeMessageUpdate(working[index]!, message)
		}
		this.effects.push({ type: "addMessage", message })
	}

	setLoading(loading: boolean): void {
		this.isLoading = loading
		this.effects.push({ type: "setLoading", loading })
	}

	setIsResumingTask(resuming: boolean): void {
		this.isResumingTask = resuming
		this.effects.push({ type: "setIsResumingTask", resuming })
	}

	setTodos(todos: TodoItem[]): void {
		this.currentTodos = todos
		this.effects.push({ type: "setTodos", todos })
	}

	emit(effect: TranscriptEffect): void {
		this.effects.push(effect)
	}

	finish(): TranscriptReduction {
		return {
			cursor: {
				seenMessageIds: this.seen,
				firstTextMessageSkipped: this.firstTextMessageSkipped,
				lastStreamed: this.lastStreamed,
				mergedStreamIds: this.merged,
				pendingCommand: this.pendingCommand,
				commandRowId: this.commandRowId,
				pendingMcp: this.pendingMcp,
				lastApiReqInfoTs: this.lastApiReqInfoTs,
			},
			view: {
				messages: this.messages,
				isLoading: this.isLoading,
				isResumingTask: this.isResumingTask,
				currentTodos: this.currentTodos,
			},
			effects: this.effects,
		}
	}
}
