import { useEffect, useRef, useCallback, useMemo } from "react"
import { useApp } from "ink"
import { randomUUID } from "crypto"
import pWaitFor from "p-wait-for"
import {
	type ExtensionMessage,
	type HistoryItem,
	type ModelSourceId,
	type RequestableModelSource,
	type WebviewMessage,
	modelSources,
} from "@tumble-code/types"

import { ExtensionHostInterface, ExtensionHostOptions, type ProfileSwitch } from "@/agent/index.js"
import type { TranscriptSink } from "@/agent/transcript-reader.js"
import type { CloudAuthChannel } from "@/lib/auth/tui-cloud-auth.js"

import { useCLIStore } from "../store.js"

const TASK_HISTORY_WAIT_TIMEOUT_MS = 2_000

/**
 * Resolve the requestable model source for a CLI provider name, if it is a
 * dynamic (non-static) source. Returns undefined for static-model providers
 * (anthropic, openai-native, etc.) so the CLI does not post a pointless
 * `requestProviderModels` for them. Most dynamic source ids match the
 * provider name directly (openrouter, ollama, lmstudio, ...).
 */
const resolveProviderModelSource = (provider: string): RequestableModelSource | undefined => {
	if (provider === "openai") {
		// The OpenAI provider routes through the openai-compatible source.
		return modelSources["openai-compatible"]
	}
	const sourceId = provider as ModelSourceId
	// `modelSources` only contains requestable (non-static) sources, so a hit
	// is always dynamic. Providers not in the map (anthropic, openai-native,
	// etc.) are static and do not need a `requestProviderModels` round-trip.
	return modelSources[sourceId]
}

function extractTaskHistory(message: ExtensionMessage): HistoryItem[] | undefined {
	if (message.type === "state" && Array.isArray(message.state?.taskHistory)) {
		return message.state.taskHistory as HistoryItem[]
	}

	if (message.type === "taskHistoryUpdated" && Array.isArray(message.taskHistory)) {
		return message.taskHistory as HistoryItem[]
	}

	return undefined
}

// TODO: Unify with TUIAppProps?
export interface UseExtensionHostOptions extends ExtensionHostOptions {
	initialPrompt?: string
	initialTaskId?: string
	initialSessionId?: string
	exitOnComplete: boolean
	/** Where the client's transcript reader sends the rows (see useTranscriptSink). */
	transcript: TranscriptSink
	createExtensionHost: (options: ExtensionHostOptions) => ExtensionHostInterface
}

export interface UseExtensionHostReturn {
	sendToExtension: (msg: WebviewMessage) => void
	runTask: (prompt: string) => Promise<void>
	cleanup: () => Promise<void>
	/** Forget the transcript bookkeeping of the current task (/new, /clear, switching tasks). */
	resetTranscript: () => void
	/** The running extension for /login and /logout. */
	cloudAuthChannel: CloudAuthChannel
	/** Run another provider profile in a mode (/model); rejects before the host exists. */
	switchProfile: (mode: string, name: string) => Promise<ProfileSwitch>
}

/**
 * Hook to manage the extension host lifecycle.
 *
 * Responsibilities:
 * - Initialize the extension host
 * - Set up event listeners for messages, task completion, and errors
 * - Handle cleanup/disposal
 * - Expose methods for sending messages and running tasks
 */
export function useExtensionHost({
	initialPrompt,
	initialTaskId,
	initialSessionId,
	exitOnComplete,
	transcript,
	createExtensionHost,
	// Everything else is an ExtensionHostOptions field and goes to the host
	// untouched: picking fields one by one here silently dropped options
	// (baseUrl once, consecutiveMistakeLimit/terminalShell/exitOnError later).
	...hostOptions
}: UseExtensionHostOptions): UseExtensionHostReturn {
	const { exit } = useApp()
	const { addMessage, setComplete, setLoading, setHasStartedTask, setError, setCurrentTaskId, setIsResumingTask } =
		useCLIStore()

	const hostRef = useRef<ExtensionHostInterface | null>(null)
	const pendingInitialTaskIdRef = useRef<string | undefined>(initialTaskId?.trim() || undefined)

	const detachTranscriptRef = useRef<(() => void) | null>(null)

	const cleanup = useCallback(async () => {
		detachTranscriptRef.current?.()
		detachTranscriptRef.current = null

		if (hostRef.current) {
			await hostRef.current.dispose()
			hostRef.current = null
		}
	}, [])

	useEffect(() => {
		let cancelled = false
		let detachTaskHistoryListener: (() => void) | undefined

		const init = async () => {
			try {
				const requestedSessionId = initialSessionId?.trim()
				let taskHistorySnapshot: HistoryItem[] = []
				let hasReceivedTaskHistory = false

				const host = createExtensionHost({ ...hostOptions, disableOutput: true, disableAskDispatcher: true })

				hostRef.current = host

				// The client reads every message into transcript rows; the sink
				// applies them to the store.
				detachTranscriptRef.current = host.client.transcript.attach(transcript)

				// One-shot listener for the --session lookup below (run() resolves --continue into a session id).
				const onTaskHistoryMessage = (msg: unknown) => {
					const taskHistory = extractTaskHistory(msg as ExtensionMessage)

					if (taskHistory) {
						taskHistorySnapshot = taskHistory
						hasReceivedTaskHistory = true
						detachTaskHistoryListener?.()
					}
				}
				detachTaskHistoryListener = () => {
					host.off("extensionWebviewMessage", onTaskHistoryMessage)
					detachTaskHistoryListener = undefined
				}
				if (requestedSessionId) {
					host.on("extensionWebviewMessage", onTaskHistoryMessage)
				}

				// A URL the extension opens in the browser (the cloud sign-in
				// page): show it, for a remote shell or a browser that did not open.
				host.on("openExternalUrl", (url) => {
					if (cancelled) {
						return
					}
					addMessage({
						id: randomUUID(),
						role: "system",
						content: `Opening your browser. If it does not open, visit:\n  ${url}`,
					})
				})

				host.client.on("taskCompleted", async (event) => {
					if (cancelled) {
						return
					}
					setComplete(true)
					setLoading(false)

					// The client also reports a finished task that was opened again
					// (resume_completed_task). That task now waits for the next
					// message, so --oneshot must not end the session on it.
					const resumed = event?.message?.type === "ask" && event.message.ask === "resume_completed_task"

					if (exitOnComplete && !resumed) {
						await cleanup()
						exit()
						setTimeout(() => process.exit(0), 100)
					}
				})

				host.client.on("error", (err: Error) => {
					if (cancelled) {
						return
					}
					setError(err.message)
					setLoading(false)
				})

				await host.activate()
				if (cancelled) {
					return
				}

				await host.startSession()
				if (cancelled) {
					return
				}

				// Request initial state from extension (triggers
				// postStateToWebview which includes taskHistory).
				host.sendToExtension({ type: "requestCommands" })
				host.sendToExtension({ type: "requestModes" })

				if (requestedSessionId) {
					try {
						await pWaitFor(() => hasReceivedTaskHistory || cancelled, {
							interval: 25,
							timeout: TASK_HISTORY_WAIT_TIMEOUT_MS,
						}).catch(() => undefined)
					} finally {
						detachTaskHistoryListener?.()
					}

					if (cancelled) {
						return
					}

					if (hasReceivedTaskHistory && !taskHistorySnapshot.some((item) => item.id === requestedSessionId)) {
						throw new Error(`Session not found in task history: ${requestedSessionId}`)
					}

					setCurrentTaskId(requestedSessionId)
					setIsResumingTask(true)
					setHasStartedTask(true)
					setLoading(true)
					host.sendToExtension({ type: "showTaskWithId", text: requestedSessionId })
					return
				}

				setLoading(false)

				if (initialPrompt) {
					setHasStartedTask(true)
					setLoading(true)
					addMessage({ id: randomUUID(), role: "user", content: initialPrompt })
					const taskId = pendingInitialTaskIdRef.current
					pendingInitialTaskIdRef.current = undefined
					await host.runTask(initialPrompt, taskId)
				}
			} catch (err) {
				if (!cancelled) {
					setError(err instanceof Error ? err.message : String(err))
					setLoading(false)
				}
			}
		}

		init()

		return () => {
			cancelled = true
			detachTaskHistoryListener?.()
			cleanup()
		}
	}, []) // Run once on mount

	// The model info of a dynamic provider (openrouter, ollama, lmstudio, ...)
	// fills the store's `routerModels`, which `getContextWindow` reads; a mode
	// switch or /model can change the provider. Static providers need none.
	const activeProvider = useCLIStore((state) => state.apiConfiguration?.apiProvider)
	useEffect(() => {
		const source = activeProvider ? resolveProviderModelSource(activeProvider) : undefined
		if (source) {
			hostRef.current?.sendToExtension({
				type: "requestProviderModels",
				modelSourceRequest: {
					requestId: `cli-provider-models-${randomUUID()}`,
					source,
					provider: activeProvider,
				},
			})
		}
	}, [activeProvider])

	// Stable sendToExtension - uses ref to always access current host.
	// This function reference never changes, preventing downstream
	// useCallback/useMemo invalidations.
	const sendToExtension = useCallback((msg: WebviewMessage) => {
		hostRef.current?.sendToExtension(msg)
	}, [])

	// Stable runTask - uses ref to always access current host.
	const runTask = useCallback((prompt: string): Promise<void> => {
		if (!hostRef.current) {
			return Promise.reject(new Error("Extension host not ready"))
		}

		const taskId = pendingInitialTaskIdRef.current
		pendingInitialTaskIdRef.current = undefined
		return hostRef.current.runTask(prompt, taskId)
	}, [])

	// Stable resetTranscript - uses ref to always access current host.
	const resetTranscript = useCallback(() => {
		hostRef.current?.client.transcript.reset()
	}, [])

	// Stable switchProfile - uses ref to always access current host.
	const switchProfile = useCallback((mode: string, name: string): Promise<ProfileSwitch> => {
		if (!hostRef.current) {
			return Promise.reject(new Error("Extension host not ready"))
		}

		return hostRef.current.switchProfile(mode, name)
	}, [])

	// Stable channel for /login and /logout - uses ref to always access current host.
	const cloudAuthChannel = useMemo<CloudAuthChannel>(
		() => ({
			send: (message) => hostRef.current?.sendToExtension(message),
			onMessage: (listener) => {
				const host = hostRef.current
				const typed = (message: unknown) => listener(message as ExtensionMessage)
				host?.on("extensionWebviewMessage", typed)
				return () => host?.off("extensionWebviewMessage", typed)
			},
			onOpenExternal: (listener) => {
				const host = hostRef.current
				host?.on("openExternalUrl", listener)
				return () => host?.off("openExternalUrl", listener)
			},
		}),
		[],
	)

	// Memoized return object to prevent unnecessary re-renders in consumers.
	return useMemo(
		() => ({
			sendToExtension,
			runTask,
			cleanup,
			resetTranscript,
			cloudAuthChannel,
			switchProfile,
		}),
		[sendToExtension, runTask, cleanup, resetTranscript, cloudAuthChannel, switchProfile],
	)
}
