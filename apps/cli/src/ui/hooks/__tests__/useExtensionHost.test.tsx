import { EventEmitter } from "events"

import { Text } from "ink"
import { render } from "ink-testing-library"
import pWaitFor from "p-wait-for"

import type { ExtensionHostInterface, ExtensionHostOptions } from "@/agent/index.js"
import { TranscriptReader, type TranscriptSink } from "@/agent/transcript-reader.js"

import { useCLIStore } from "../../store.js"
import { useExtensionHost } from "../useExtensionHost.js"

const sink: TranscriptSink = {
	view: () => ({ messages: [], isLoading: false, isResumingTask: false, currentTodos: [] }),
	nonInteractive: () => false,
	apply: () => {},
}

describe("useExtensionHost", () => {
	beforeEach(() => {
		useCLIStore.getState().reset()
	})

	it("hands every host option to the extension host, with output disabled", async () => {
		const options: ExtensionHostOptions = {
			mode: "architect",
			consecutiveMistakeLimit: 3,
			providerOverride: { apiProvider: "openai", openAiModelId: "GLM-5.3-Flash-NVFP4" },
			workspacePath: "/tmp/ws",
			extensionPath: "/tmp/ext",
			nonInteractive: true,
			ephemeral: false,
			debug: false,
			terminalShell: "/bin/zsh",
			exitOnError: true,
		}

		const createExtensionHost = vi.fn((_options: ExtensionHostOptions) => {
			const host = {
				on: vi.fn(),
				off: vi.fn(),
				client: { on: vi.fn(), transcript: { attach: vi.fn(() => () => {}) } },
				activate: vi.fn(async () => {}),
				startSession: vi.fn(async () => {}),
				sendToExtension: vi.fn(),
				dispose: vi.fn(async () => {}),
			}
			return host as unknown as ExtensionHostInterface
		})

		function Harness() {
			useExtensionHost({ ...options, exitOnComplete: false, transcript: sink, createExtensionHost })
			return <Text>harness</Text>
		}

		render(<Harness />)
		await pWaitFor(() => createExtensionHost.mock.calls.length > 0, { timeout: 2000 })

		expect(createExtensionHost).toHaveBeenCalledWith({
			...options,
			disableOutput: true,
			disableAskDispatcher: true,
		})
	})
})

describe("useExtensionHost task completion", () => {
	const options: ExtensionHostOptions = {
		mode: "code",
		workspacePath: "/tmp/ws",
		extensionPath: "/tmp/ext",
		nonInteractive: false,
		ephemeral: true,
		debug: false,
	}

	beforeEach(() => {
		useCLIStore.getState().reset()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	async function mount() {
		const client = Object.assign(new EventEmitter(), { transcript: new TranscriptReader() })
		const dispose = vi.fn(async () => {})
		const host = {
			on: vi.fn(),
			off: vi.fn(),
			client,
			activate: vi.fn(async () => {}),
			startSession: vi.fn(async () => {}),
			sendToExtension: vi.fn(),
			dispose,
		}
		const createExtensionHost = vi.fn(() => host as unknown as ExtensionHostInterface)

		function Harness() {
			useExtensionHost({ ...options, exitOnComplete: true, transcript: sink, createExtensionHost })
			return <Text>harness</Text>
		}

		render(<Harness />)
		await pWaitFor(() => host.activate.mock.calls.length > 0, { timeout: 2000 })
		return { client, dispose }
	}

	/**
	 * Report the task as completed with the given ask and run past the hook's
	 * 100 ms delay before process.exit on a fake clock, so a slow runner cannot
	 * outlast the wait.
	 */
	async function completeTask(client: EventEmitter, ask: string) {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
		client.emit("taskCompleted", {
			success: true,
			message: { ts: 1, type: "ask", ask, text: "" },
			stateInfo: {},
		})
		await vi.advanceTimersByTimeAsync(100)
	}

	// The client reports `taskCompleted` for `resume_completed_task` too (the
	// ask the core shows when a finished task is opened again), see the
	// ExtensionClient spec. That is a task waiting for the next message, not a
	// task that just finished, so --oneshot must not end the session there.
	it("does not exit with --oneshot when a completed task is resumed", async () => {
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
		const { client, dispose } = await mount()

		await completeTask(client, "resume_completed_task")

		expect(dispose).not.toHaveBeenCalled()
		expect(exit).not.toHaveBeenCalled()
		expect(useCLIStore.getState().isLoading).toBe(false)
		exit.mockRestore()
	})

	it("exits with --oneshot when the task completes", async () => {
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never)
		const { client, dispose } = await mount()

		await completeTask(client, "completion_result")

		expect(dispose).toHaveBeenCalled()
		expect(exit).toHaveBeenCalledWith(0)
		exit.mockRestore()
	})
})

describe("useExtensionHost cloud sign-in", () => {
	const options: ExtensionHostOptions = {
		mode: "code",
		workspacePath: "/tmp/ws",
		extensionPath: "/tmp/ext",
		nonInteractive: false,
		ephemeral: true,
		debug: false,
	}

	beforeEach(() => {
		useCLIStore.getState().reset()
	})

	async function mount() {
		const host = Object.assign(new EventEmitter(), {
			client: Object.assign(new EventEmitter(), { transcript: new TranscriptReader() }),
			activate: vi.fn(async () => {}),
			startSession: vi.fn(async () => {}),
			sendToExtension: vi.fn(),
			dispose: vi.fn(async () => {}),
		})
		let channel: ReturnType<typeof useExtensionHost>["cloudAuthChannel"] | undefined

		function Harness() {
			channel = useExtensionHost({
				...options,
				exitOnComplete: false,
				transcript: sink,
				createExtensionHost: () => host as unknown as ExtensionHostInterface,
			}).cloudAuthChannel
			return <Text>harness</Text>
		}

		render(<Harness />)
		await pWaitFor(() => host.activate.mock.calls.length > 0, { timeout: 2000 })
		return { host, channel: channel! }
	}

	it("shows every URL the extension opens in the browser", async () => {
		const { host } = await mount()

		host.emit("openExternalUrl", "http://cloud.test/extension/sign-in?state=s1")

		expect(useCLIStore.getState().messages.at(-1)).toMatchObject({
			role: "system",
			content:
				"Opening your browser. If it does not open, visit:\n  http://cloud.test/extension/sign-in?state=s1",
		})
	})

	it("gives /login a channel to the running host", async () => {
		const { host, channel } = await mount()
		const messages: unknown[] = []
		const urls: string[] = []
		const stopMessages = channel.onMessage((message) => messages.push(message))
		const stopUrls = channel.onOpenExternal((url) => urls.push(url))

		channel.send({ type: "rooCloudSignOut" })
		host.emit("extensionWebviewMessage", { type: "cloudAuthResult", text: "rooCloudSignOut", success: true })
		host.emit("openExternalUrl", "http://cloud.test/x")
		stopMessages()
		stopUrls()
		host.emit("extensionWebviewMessage", { type: "cloudAuthResult" })

		expect(host.sendToExtension).toHaveBeenCalledWith({ type: "rooCloudSignOut" })
		expect(messages).toEqual([{ type: "cloudAuthResult", text: "rooCloudSignOut", success: true }])
		expect(urls).toEqual(["http://cloud.test/x"])
	})
})

describe("useExtensionHost session start", () => {
	beforeEach(() => {
		useCLIStore.getState().reset()
	})

	async function mount() {
		const order: string[] = []
		const host = Object.assign(new EventEmitter(), {
			client: Object.assign(new EventEmitter(), { transcript: new TranscriptReader() }),
			activate: vi.fn(async () => {}),
			startSession: vi.fn(async () => void order.push("startSession")),
			runTask: vi.fn(async () => void order.push("runTask")),
			sendToExtension: vi.fn(),
			dispose: vi.fn(async () => {}),
		})

		function Harness() {
			useExtensionHost({
				mode: "code",
				workspacePath: "/tmp/ws",
				extensionPath: "/tmp/ext",
				ephemeral: true,
				debug: false,
				initialPrompt: "hello",
				exitOnComplete: false,
				transcript: sink,
				createExtensionHost: () => host as unknown as ExtensionHostInterface,
			})
			return <Text>harness</Text>
		}

		render(<Harness />)
		await pWaitFor(() => host.runTask.mock.calls.length > 0, { timeout: 2000 })
		return { host, order }
	}

	it("starts the session before the first task", async () => {
		const { order } = await mount()

		expect(order).toEqual(["startSession", "runTask"])
	})

	it("asks for the model list of each dynamic provider the extension runs", async () => {
		const { host } = await mount()
		const requests = () =>
			host.sendToExtension.mock.calls
				.map(([message]) => message)
				.filter((message) => message.type === "requestProviderModels")
				.map((message) => message.modelSourceRequest.provider)

		useCLIStore.getState().setApiConfiguration({ apiProvider: "openrouter" })
		await vi.waitFor(() => expect(requests()).toEqual(["openrouter"]))

		// anthropic lists its models statically.
		useCLIStore.getState().setApiConfiguration({ apiProvider: "anthropic" })
		await new Promise((resolve) => setTimeout(resolve, 50))
		useCLIStore.getState().setApiConfiguration({ apiProvider: "ollama" })

		await vi.waitFor(() => expect(requests()).toEqual(["openrouter", "ollama"]))
	})

	it("aborts initialization without using a disposed host when unmounted mid-activate", async () => {
		let resolveActivate!: () => void
		const host = Object.assign(new EventEmitter(), {
			client: Object.assign(new EventEmitter(), { transcript: new TranscriptReader() }),
			activate: vi.fn(
				() =>
					new Promise<void>((resolve) => {
						resolveActivate = resolve
					}),
			),
			startSession: vi.fn(async () => {}),
			runTask: vi.fn(async () => {}),
			sendToExtension: vi.fn(),
			dispose: vi.fn(async () => {}),
		})

		function Harness() {
			useExtensionHost({
				mode: "code",
				workspacePath: "/tmp/ws",
				extensionPath: "/tmp/ext",
				ephemeral: true,
				debug: false,
				initialPrompt: "should not run",
				exitOnComplete: false,
				transcript: sink,
				createExtensionHost: () => host as unknown as ExtensionHostInterface,
			})
			return <Text>harness</Text>
		}

		const { unmount } = render(<Harness />)
		await pWaitFor(() => host.activate.mock.calls.length > 0, { timeout: 2000 })

		unmount()
		resolveActivate()
		await new Promise((resolve) => setTimeout(resolve, 25))

		expect(host.dispose).toHaveBeenCalledTimes(1)
		expect(host.startSession).not.toHaveBeenCalled()
		expect(host.sendToExtension).not.toHaveBeenCalled()
		expect(host.runTask).not.toHaveBeenCalled()
	})

	it("detaches the one-shot taskHistory listener after receiving the snapshot when resuming", async () => {
		const host = Object.assign(new EventEmitter(), {
			client: Object.assign(new EventEmitter(), { transcript: new TranscriptReader() }),
			activate: vi.fn(async () => {}),
			startSession: vi.fn(async () => {}),
			sendToExtension: vi.fn((msg: { type: string }) => {
				if (msg.type === "requestModes") {
					host.emit("extensionWebviewMessage", {
						type: "taskHistoryUpdated",
						taskHistory: [
							{
								id: "sess-1",
								number: 1,
								ts: 1,
								task: "Resumed",
								tokensIn: 0,
								tokensOut: 0,
								totalCost: 0,
							},
						],
					})
				}
			}),
			dispose: vi.fn(async () => {}),
		})

		function Harness() {
			useExtensionHost({
				mode: "code",
				workspacePath: "/tmp/ws",
				extensionPath: "/tmp/ext",
				ephemeral: false,
				debug: false,
				initialSessionId: "sess-1",
				exitOnComplete: false,
				transcript: sink,
				createExtensionHost: () => host as unknown as ExtensionHostInterface,
			})
			return <Text>harness</Text>
		}

		render(<Harness />)
		await pWaitFor(
			() => host.sendToExtension.mock.calls.some(([m]) => (m as { type: string }).type === "showTaskWithId"),
			{ timeout: 2000 },
		)

		expect(host.listenerCount("extensionWebviewMessage")).toBe(0)
	})
})
