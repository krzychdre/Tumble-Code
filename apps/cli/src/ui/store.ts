import { create } from "zustand"

import type {
	ClineApiReqInfo,
	IndexingStatus,
	TokenUsage,
	ProviderSettings,
	QueuedMessage,
	TodoItem,
	McpServer,
} from "@tumble-code/types"

import type { ProfilesState } from "../lib/utils/model-command.js"

import type { CloudStatus, TUIMessage, PendingAsk, TaskHistoryItem } from "./types.js"
import type { FileResult, SlashCommandResult, ModeResult } from "./components/autocomplete/index.js"

/**
 * Shallow array equality check - compares array length and element references.
 * Used to prevent unnecessary state updates when array content hasn't changed.
 */
function shallowArrayEqual<T>(a: T[], b: T[]): boolean {
	if (a === b) return true
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false
	}
	return true
}

/**
 * Streaming message debounce configuration.
 * Batches rapid partial message updates to reduce re-renders during streaming.
 * Higher values = fewer renders but text appears more "chunky"
 * Lower values = smoother text but more renders
 */
const STREAMING_DEBOUNCE_MS = 150 // 150ms debounce for aggressive batching

// Pending streaming updates - batched and flushed after debounce interval
interface PendingStreamUpdate {
	id: string
	content: string
	partial: boolean
	timestamp: number
	/**
	 * Structured tool payload of the delivery, for rows whose body lives in
	 * `toolData` rather than in `content`. A streaming command row renders
	 * `toolData.output`, so without this the row would stay frozen on its first
	 * chunk until the non-partial delivery replaced the whole message.
	 */
	toolData?: TUIMessage["toolData"]
}

const pendingStreamUpdates: Map<string, PendingStreamUpdate> = new Map()
let streamingDebounceTimer: ReturnType<typeof setTimeout> | null = null

function clearPendingStreamUpdates(): void {
	if (streamingDebounceTimer) {
		clearTimeout(streamingDebounceTimer)
		streamingDebounceTimer = null
	}
	pendingStreamUpdates.clear()
}

/**
 * Apply every queued partial update right now and drop the debounce timer.
 *
 * Why this is exported and not just the timer body: the promotion rule
 * (`getStaticCount` in `transcript.ts`) promotes every message into ink's
 * `<Static>` region as soon as the agent goes idle, and `<Static>` prints each
 * item exactly once and never re-renders it. A chunk still sitting in the
 * 150 ms queue when the stream ends would therefore be applied to the store
 * AFTER the message was already printed, leaving scrollback with a copy of the
 * answer that is missing its last chunk. Flushing on the loading -> idle edge
 * closes that window.
 */
export function flushPendingStreamUpdates(): void {
	if (streamingDebounceTimer) {
		clearTimeout(streamingDebounceTimer)
		streamingDebounceTimer = null
	}

	const updates = Array.from(pendingStreamUpdates.values())
	pendingStreamUpdates.clear()

	if (updates.length === 0) return

	// Apply all pending updates in one state change
	const newMessages = [...useCLIStore.getState().messages]
	let hasChanges = false

	for (const update of updates) {
		const idx = newMessages.findIndex((m) => m.id === update.id)
		if (idx !== -1 && newMessages[idx]) {
			newMessages[idx] = {
				...newMessages[idx],
				content: update.content,
				partial: update.partial,
				...(update.toolData ? { toolData: update.toolData } : {}),
			}
			hasChanges = true
		}
	}

	// Only write when something actually changed, so an empty flush cannot
	// invalidate the messages array reference and re-render the whole transcript.
	if (hasChanges) {
		useCLIStore.setState({ messages: newMessages })
	}
}

/**
 * RouterModels type for context window lookup.
 * Simplified version - we only need contextWindow from ModelInfo.
 */
export type RouterModels = Record<string, Record<string, { contextWindow?: number }>>

/**
 * CLI application state.
 *
 * Note: Autocomplete picker UI state (isOpen, selectedIndex) is now managed
 * by the useAutocompletePicker hook. The store only holds data that needs
 * to be shared between components or persisted (like search results from API).
 */
interface CLIState {
	// Message history
	messages: TUIMessage[]
	pendingAsk: PendingAsk | null

	// Task state
	isLoading: boolean
	isComplete: boolean
	hasStartedTask: boolean
	error: string | null

	// Task resumption flag - true when resuming a task from history
	// Used to modify message processing behavior (e.g., don't skip first text message)
	isResumingTask: boolean

	// When the agent last started working, i.e. when isLoading last went from
	// false to true. Kept here rather than in a ref so the first frame of the
	// spinner already has it.
	turnStartedAt: number | null

	// When the latest request to the model began (the `ts` of its
	// `api_req_started`), so the spinner can time the current step next to the
	// whole turn. Replayed history can deliver older values; see markStepStarted.
	stepStartedAt: number | null

	// The latest request whose token counts the server has reported (the ts
	// of its `api_req_started`). While it is older than stepStartedAt, the
	// current request is still streaming and its output is only estimated.
	stepCountedAt: number | null

	// Autocomplete data (from API/extension)
	fileSearchResults: FileResult[]
	allSlashCommands: SlashCommandResult[]
	availableModes: ModeResult[]

	// Task history (for resuming previous tasks)
	taskHistory: TaskHistoryItem[]

	// Current task ID (for detecting same-task reselection)
	currentTaskId: string | null

	// Current mode (updated reactively when mode changes)
	currentMode: string | null

	// Token usage metrics (from consolidateTokenUsage)
	tokenUsage: TokenUsage | null

	// Latest completed API request info (for local inference metrics in footer)
	lastApiReqInfo: ClineApiReqInfo | null

	// Model info for context window lookup
	routerModels: RouterModels | null
	apiConfiguration: ProviderSettings | null

	// Todo list tracking
	currentTodos: TodoItem[]
	previousTodos: TodoItem[]

	// MCP servers as McpHub reports them. They belong to the process, not to
	// a task, so neither reset clears them.
	mcpServers: McpServer[]

	// The cloud session and its bridge (footer status). Process-wide too.
	cloudStatus: CloudStatus | null

	// The code index of the workspace (footer status). Process-wide too.
	codeIndexStatus: IndexingStatus | null

	// The provider profiles (/model, the mode-switch toast). Process-wide too.
	profiles: ProfilesState | null

	// User messages queued while the current task is running (from state.messageQueue).
	messageQueue: QueuedMessage[]
}

interface CLIActions {
	// Message actions
	addMessage: (msg: TUIMessage) => void

	// Task actions
	setPendingAsk: (ask: PendingAsk | null) => void
	setLoading: (loading: boolean) => void
	setComplete: (complete: boolean) => void
	setHasStartedTask: (started: boolean) => void
	setError: (error: string | null) => void
	reset: () => void
	/** Reset for task switching - preserves global state (taskHistory, modes, commands) */
	resetForTaskSwitch: () => void
	/** Set the isResumingTask flag - used when resuming a task from history */
	setIsResumingTask: (isResuming: boolean) => void
	/** Record the start of a request to the model; an earlier start never replaces a later one. */
	markStepStarted: (ts: number) => void
	/** Record that a request's token counts arrived; forward-only like markStepStarted. */
	markStepCounted: (ts: number) => void

	// Autocomplete data actions
	setFileSearchResults: (results: FileResult[]) => void
	setAllSlashCommands: (commands: SlashCommandResult[]) => void
	setAvailableModes: (modes: ModeResult[]) => void

	// Task history action
	setTaskHistory: (history: TaskHistoryItem[]) => void

	// Current task ID action
	setCurrentTaskId: (taskId: string | null) => void

	// Current mode action
	setCurrentMode: (mode: string | null) => void

	// Metrics actions
	setTokenUsage: (usage: TokenUsage | null) => void
	setLastApiReqInfo: (info: ClineApiReqInfo | null) => void
	setRouterModels: (models: RouterModels | null) => void
	setApiConfiguration: (config: ProviderSettings | null) => void

	// Todo actions
	setTodos: (todos: TodoItem[]) => void

	// MCP actions
	setMcpServers: (servers: McpServer[]) => void

	// Cloud status action; an equal status keeps the old object.
	setCloudStatus: (status: CloudStatus) => void

	setCodeIndexStatus: (status: IndexingStatus) => void

	setProfiles: (profiles: ProfilesState) => void

	setMessageQueue: (queue: QueuedMessage[]) => void
}

const initialState: CLIState = {
	messages: [],
	pendingAsk: null,
	isLoading: false,
	isComplete: false,
	hasStartedTask: false,
	error: null,
	isResumingTask: false,
	turnStartedAt: null,
	stepStartedAt: null,
	stepCountedAt: null,
	fileSearchResults: [],
	allSlashCommands: [],
	availableModes: [],
	taskHistory: [],
	currentTaskId: null,
	currentMode: null,
	tokenUsage: null,
	lastApiReqInfo: null,
	routerModels: null,
	apiConfiguration: null,
	currentTodos: [],
	previousTodos: [],
	mcpServers: [],
	cloudStatus: null,
	codeIndexStatus: null,
	profiles: null,
	messageQueue: [],
}

export const useCLIStore = create<CLIState & CLIActions>((set, get) => ({
	...initialState,

	addMessage: (msg) => {
		const state = get()
		// Check if message already exists (by ID).
		const existingIndex = state.messages.findIndex((m) => m.id === msg.id)

		// For NEW messages (not updates) - always apply immediately
		if (existingIndex === -1) {
			set({ messages: [...state.messages, msg] })
			return
		}

		// For UPDATES to existing messages:
		// If partial (streaming) and message exists, debounce the update
		if (msg.partial) {
			// Queue the update
			pendingStreamUpdates.set(msg.id, {
				id: msg.id,
				content: msg.content,
				partial: true,
				timestamp: Date.now(),
				toolData: msg.toolData,
			})

			// Schedule flush if not already scheduled. The timer body is the same
			// code the idle flush runs, so both paths stay in sync by construction.
			if (!streamingDebounceTimer) {
				streamingDebounceTimer = setTimeout(flushPendingStreamUpdates, STREAMING_DEBOUNCE_MS)
			}
			return
		}

		// Non-partial update (final message) - apply immediately and clear any pending
		// This ensures the final complete message is always shown
		pendingStreamUpdates.delete(msg.id)

		const updated = [...state.messages]
		updated[existingIndex] = msg
		set({ messages: updated })
	},

	setPendingAsk: (ask) => set({ pendingAsk: ask }),
	setLoading: (loading) => {
		// Going idle is what makes `getStaticCount` promote the trailing messages
		// into scrollback, and `<Static>` prints an item once: a chunk still in the
		// debounce queue has to be applied BEFORE that happens, or the printed copy
		// would be permanently missing its last chunk.
		if (!loading) flushPendingStreamUpdates()
		set((state) => ({
			isLoading: loading,
			turnStartedAt: loading && !state.isLoading ? Date.now() : state.turnStartedAt,
		}))
	},
	setComplete: (complete) => set({ isComplete: complete }),
	setHasStartedTask: (started) => set({ hasStartedTask: started }),
	setError: (error) => set({ error }),
	reset: () => {
		clearPendingStreamUpdates()
		set((state) => ({
			...initialState,
			mcpServers: state.mcpServers,
			cloudStatus: state.cloudStatus,
			codeIndexStatus: state.codeIndexStatus,
			profiles: state.profiles,
		}))
	},
	resetForTaskSwitch: () => {
		clearPendingStreamUpdates()
		set((state) => ({
			// Clear task-specific state
			messages: [],
			pendingAsk: null,
			isLoading: false,
			isComplete: false,
			hasStartedTask: false,
			error: null,
			isResumingTask: false,
			stepStartedAt: null,
			stepCountedAt: null,
			tokenUsage: null,
			lastApiReqInfo: null,
			currentTodos: [],
			previousTodos: [],
			messageQueue: [],
			// currentTaskId is preserved - will be updated to new task ID by caller
			currentTaskId: state.currentTaskId,
			// PRESERVE global state - don't clear these
			taskHistory: state.taskHistory,
			availableModes: state.availableModes,
			allSlashCommands: state.allSlashCommands,
			fileSearchResults: state.fileSearchResults,
			currentMode: state.currentMode,
			routerModels: state.routerModels,
			apiConfiguration: state.apiConfiguration,
			mcpServers: state.mcpServers,
		}))
	},
	setIsResumingTask: (isResuming) => set({ isResumingTask: isResuming }),
	// The core re-delivers `api_req_started` under the same ts when it adds the
	// request's cost, and a state push replays every earlier one, so only a
	// later start may move the mark.
	markStepStarted: (ts) =>
		set((state) => (state.stepStartedAt !== null && state.stepStartedAt >= ts ? state : { stepStartedAt: ts })),
	markStepCounted: (ts) =>
		set((state) => (state.stepCountedAt !== null && state.stepCountedAt >= ts ? state : { stepCountedAt: ts })),
	// Use shallow equality to prevent unnecessary re-renders when array content is the same
	setFileSearchResults: (results) =>
		set((state) => (shallowArrayEqual(state.fileSearchResults, results) ? state : { fileSearchResults: results })),
	setAllSlashCommands: (commands) =>
		set((state) => (shallowArrayEqual(state.allSlashCommands, commands) ? state : { allSlashCommands: commands })),
	setAvailableModes: (modes) =>
		set((state) => (shallowArrayEqual(state.availableModes, modes) ? state : { availableModes: modes })),
	setTaskHistory: (history) =>
		set((state) => (shallowArrayEqual(state.taskHistory, history) ? state : { taskHistory: history })),
	setCurrentTaskId: (taskId) => set({ currentTaskId: taskId }),
	setCurrentMode: (mode) => set({ currentMode: mode }),
	setTokenUsage: (usage) => set({ tokenUsage: usage }),
	setLastApiReqInfo: (info) => set({ lastApiReqInfo: info }),
	setRouterModels: (models) => set({ routerModels: models }),
	setApiConfiguration: (config) => set({ apiConfiguration: config }),
	setTodos: (todos) => set((state) => ({ previousTodos: state.currentTodos, currentTodos: todos })),
	setMcpServers: (servers) => set({ mcpServers: servers }),
	setCloudStatus: (status) => {
		const current = get().cloudStatus
		if (current?.signedIn === status.signedIn && current.remoteControl === status.remoteControl) {
			return
		}
		set({ cloudStatus: status })
	},
	setCodeIndexStatus: (status) => set({ codeIndexStatus: status }),
	setProfiles: (profiles) => set({ profiles }),
	setMessageQueue: (queue) => set({ messageQueue: queue }),
}))
