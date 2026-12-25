import { EventEmitter } from "events"
import path from "path"
import { act } from "react"
import { stripVTControlCharacters } from "util"

import { render } from "ink-testing-library"

import type { ExtensionMessage, WebviewMessage } from "@tumble-code/types"

import type { ExtensionHostInterface, ExtensionHostOptions } from "@/agent/index.js"
import { TranscriptReader } from "@/agent/transcript-reader.js"

import { App, type TUIAppProps } from "../App.js"
import { useCLIStore } from "../store.js"
import { useUIStateStore } from "../stores/uiStateStore.js"
import { useToastStore } from "../hooks/useToast.js"

vi.mock("../../lib/storage/history.js", () => ({
	loadHistory: async () => [],
	addToHistory: async (entry: string) => [entry],
}))

class FakeHost extends EventEmitter {
	client = Object.assign(new EventEmitter(), { transcript: new TranscriptReader() })
	sent: WebviewMessage[] = []

	constructor() {
		super()
		this.on("extensionWebviewMessage", (message: ExtensionMessage) => this.client.transcript.handleMessage(message))
	}

	activate = vi.fn(async () => {})
	startSession = vi.fn(async () => {})
	runTask = vi.fn(async () => {})
	resumeTask = vi.fn(async () => {})
	sendToExtension = vi.fn((message: WebviewMessage) => {
		this.sent.push(message)
	})
	dispose = vi.fn(async () => {})
}

function flush(ms = 20): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function plain(frame: string | undefined): string {
	return stripVTControlCharacters(frame ?? "")
}

async function mountApp() {
	let host!: FakeHost
	const props: TUIAppProps = {
		initialPrompt: "Initial task",
		version: "0.0.0-test",
		mode: "code",
		startProviderSettings: { apiProvider: "anthropic", apiModelId: "claude-test" },
		workspacePath: path.resolve("/tmp/cli-app-typeahead"),
		extensionPath: path.resolve("/tmp/cli-app-typeahead-ext"),
		nonInteractive: false,
		ephemeral: true,
		debug: false,
		exitOnComplete: false,
		createExtensionHost: (_options: ExtensionHostOptions) => {
			host = new FakeHost()
			return host as unknown as ExtensionHostInterface
		},
	}

	let view!: ReturnType<typeof render>
	await act(async () => {
		view = render(<App {...props} />)
	})
	await vi.waitFor(() => expect(host.runTask).toHaveBeenCalledWith("Initial task", undefined))
	return { host, view }
}

describe("App type-ahead queuing and 2-stage Escape", () => {
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
		useCLIStore.setState(useCLIStore.getInitialState())
		useUIStateStore.setState(useUIStateStore.getInitialState())
		useToastStore.setState(useToastStore.getInitialState())
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("keeps input active while loading with no pending ask and queues submitted messages", async () => {
		const { host, view } = await mountApp()
		expect(useCLIStore.getState().isLoading).toBe(true)
		expect(useCLIStore.getState().pendingAsk).toBeNull()

		await act(async () => {
			view.stdin.write("check tests next")
		})
		await vi.waitFor(() => expect(plain(view.lastFrame())).toContain("check tests next"))

		await act(async () => {
			view.stdin.write("\r")
		})

		await vi.waitFor(() => {
			expect(host.sent).toContainEqual({ type: "queueMessage", text: "check tests next" })
		})

		view.unmount()
	})

	it("shows a compact queued-message pill above InputArea when state.messageQueue has items", async () => {
		const { host, view } = await mountApp()

		await act(async () => {
			host.emit("extensionWebviewMessage", {
				type: "state",
				state: {
					mode: "code",
					messageQueue: [
						{ id: "q1", timestamp: 1, text: "First queued follow-up" },
						{ id: "q2", timestamp: 2, text: "Second queued follow-up" },
					],
				},
			} as unknown as ExtensionMessage)
		})

		await vi.waitFor(() => {
			const frame = plain(view.lastFrame())
			expect(frame).toContain("2 queued")
			expect(frame).toContain("First queued follow-up")
			expect(frame).toContain("(+1 more)")
		})

		view.unmount()
	})

	it("clears draft on first Escape and cancels the active task on second Escape", async () => {
		const { host, view } = await mountApp()

		await act(async () => {
			view.stdin.write("draft text")
		})
		await vi.waitFor(() => expect(useUIStateStore.getState().hasInputDraft).toBe(true))

		await act(async () => {
			view.stdin.write("\x1b")
		})
		await flush(40)

		expect(useUIStateStore.getState().hasInputDraft).toBe(false)
		expect(host.sent.some((m) => m.type === "cancelTask")).toBe(false)

		await act(async () => {
			view.stdin.write("\x1b")
		})
		await vi.waitFor(() => expect(host.sent).toContainEqual({ type: "cancelTask" }))

		view.unmount()
	})
})
