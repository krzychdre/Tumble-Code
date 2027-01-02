import { EventEmitter } from "events"
import fs from "fs"
import os from "os"
import path from "path"

import { Text } from "ink"
import { render } from "ink-testing-library"
import type { WebviewMessage } from "@tumble-code/types"

import {
	PERMISSIONS_COMMAND_USAGE,
	getPermissionSettings,
	getPermissionsCommandHelp,
	type PermissionMode,
} from "../../../lib/utils/permissions.js"
import type { CloudAuthChannel } from "../../../lib/auth/tui-cloud-auth.js"
import type { ProfileSwitch } from "../../../agent/extension-host.js"
import { getSettingsPath } from "../../../lib/storage/index.js"
import { useCLIStore } from "../../store.js"
import { useUIStateStore } from "../../stores/uiStateStore.js"
import { useTaskSubmit, type UseTaskSubmitReturn } from "../useTaskSubmit.js"

/** The host members a test does not look at (the TUI always passes all of them). */
const idleHost = {
	switchProfile: (): Promise<ProfileSwitch> => {
		throw new Error("switchProfile is not part of this test")
	},
	cloudAuth: { send: () => {}, onMessage: () => () => {}, onOpenExternal: () => () => {} } satisfies CloudAuthChannel,
}

describe("useTaskSubmit permission commands", () => {
	let api: UseTaskSubmitReturn
	let permissionMode: PermissionMode
	let sendToExtension: ReturnType<typeof vi.fn<(message: WebviewMessage) => void>>
	let runTask: ReturnType<typeof vi.fn<(prompt: string) => Promise<void>>>
	let onPermissionModeChange: ReturnType<typeof vi.fn<(mode: PermissionMode) => void>>

	function Harness() {
		api = useTaskSubmit({
			...idleHost,
			sendToExtension,
			runTask,
			resetTranscript: () => {},
			permissionMode,
			onPermissionModeChange,
		})
		return <Text>harness</Text>
	}

	beforeEach(() => {
		useCLIStore.getState().reset()
		permissionMode = "ask"
		sendToExtension = vi.fn()
		runTask = vi.fn(async () => undefined)
		onPermissionModeChange = vi.fn((mode: PermissionMode) => {
			permissionMode = mode
		})
		render(<Harness />)
	})

	it("shows the current mode and available options without changing settings or reaching the model", async () => {
		await api.handleSubmit("/permissions")

		expect(sendToExtension).not.toHaveBeenCalled()
		expect(onPermissionModeChange).not.toHaveBeenCalled()
		expect(runTask).not.toHaveBeenCalled()
		expect(useCLIStore.getState().messages).toMatchObject([
			{
				role: "system",
				content: getPermissionsCommandHelp("ask"),
			},
		])
	})

	it("enables auto-approval explicitly without starting or continuing a model turn", async () => {
		await api.handleSubmit("/permissions allow")

		expect(sendToExtension).toHaveBeenCalledOnce()
		expect(sendToExtension).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: getPermissionSettings("allow"),
		})
		expect(onPermissionModeChange).toHaveBeenCalledWith("allow")
		expect(runTask).not.toHaveBeenCalled()
		expect(useCLIStore.getState().messages).toMatchObject([
			{
				role: "system",
				content: "Permissions: allowing actions without approval for this session.",
			},
		])
	})

	it("applies an explicit manual-approval mode even when a task already exists", async () => {
		permissionMode = "allow"
		useCLIStore.getState().setHasStartedTask(true)
		render(<Harness />)

		await api.handleSubmit("/permissions ask")

		expect(sendToExtension).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: getPermissionSettings("ask"),
		})
		expect(onPermissionModeChange).toHaveBeenCalledWith("ask")
		expect(runTask).not.toHaveBeenCalled()
		expect(useCLIStore.getState().messages.at(-1)).toMatchObject({
			role: "system",
			content: "Permissions: asking before actions for this session.",
		})
	})

	it("shows usage for invalid arguments without changing settings or reaching the model", async () => {
		await api.handleSubmit("/permissions everything")

		expect(sendToExtension).not.toHaveBeenCalled()
		expect(onPermissionModeChange).not.toHaveBeenCalled()
		expect(runTask).not.toHaveBeenCalled()
		expect(useCLIStore.getState().messages).toMatchObject([{ role: "system", content: PERMISSIONS_COMMAND_USAGE }])
	})
})

describe("useTaskSubmit conversation commands", () => {
	let api: UseTaskSubmitReturn
	let sendToExtension: ReturnType<typeof vi.fn<(message: WebviewMessage) => void>>
	let runTask: ReturnType<typeof vi.fn<(prompt: string) => Promise<void>>>
	let resetTranscript: ReturnType<typeof vi.fn<() => void>>
	let frames: string[]

	function Harness() {
		api = useTaskSubmit({
			...idleHost,
			sendToExtension,
			runTask,
			resetTranscript,
			permissionMode: "ask",
			onPermissionModeChange: vi.fn(),
		})
		return <Text>harness</Text>
	}

	beforeEach(() => {
		useCLIStore.getState().reset()
		useUIStateStore.setState(useUIStateStore.getInitialState())
		sendToExtension = vi.fn()
		runTask = vi.fn(async () => undefined)
		resetTranscript = vi.fn()

		// Stand in for a conversation already in progress.
		useCLIStore.getState().setHasStartedTask(true)
		useCLIStore.getState().addMessage({ id: "m1", role: "user", content: "hello" })

		frames = render(<Harness />).frames
	})

	const expectConversationReset = () => {
		expect(useCLIStore.getState().messages).toEqual([])
		expect(useCLIStore.getState().hasStartedTask).toBe(false)
		expect(resetTranscript).toHaveBeenCalledTimes(1)
		expect(sendToExtension.mock.calls.map(([msg]) => msg.type)).toEqual([
			"clearTask",
			"requestCommands",
			"requestModes",
		])
		expect(runTask).not.toHaveBeenCalled()
	}

	describe("/mcp", () => {
		it("opens the MCP panel without touching the conversation, the extension or the model", async () => {
			await api.handleSubmit("/mcp")

			expect(useUIStateStore.getState().showMcpPanel).toBe(true)
			expect(useCLIStore.getState().messages).toHaveLength(1)
			expect(sendToExtension).not.toHaveBeenCalled()
			expect(runTask).not.toHaveBeenCalled()
		})
	})

	describe("/resume", () => {
		it("asks the prompt to open the task history picker, without touching the extension or the model", async () => {
			await api.handleSubmit("/resume")

			expect(useUIStateStore.getState().requestedInput).toBe("#")
			expect(sendToExtension).not.toHaveBeenCalled()
			expect(runTask).not.toHaveBeenCalled()
		})
	})

	describe("/clear", () => {
		it("drops the conversation and re-requests what the reset wiped", async () => {
			await api.handleSubmit("/clear")

			expectConversationReset()
		})

		it("wipes the screen and its scrollback", async () => {
			await api.handleSubmit("/clear")

			const written = frames.join("")
			expect(written).toContain("\x1b[2J")
			expect(written).toContain(process.platform === "win32" ? "\x1b[0f" : "\x1b[3J")
		})

		it("bumps the clear epoch so the banner prints again", async () => {
			await api.handleSubmit("/clear")

			expect(useUIStateStore.getState().transcriptClearEpoch).toBe(1)
		})

		it("wipes before resetting, so the reprinted banner survives", async () => {
			const order: string[] = []
			frames.push = ((...args: string[]) => {
				order.push("write")
				return Array.prototype.push.apply(frames, args)
			}) as typeof frames.push
			const unsubscribe = useCLIStore.subscribe(() => order.push("reset"))

			await api.handleSubmit("/clear")
			unsubscribe()

			expect(order.indexOf("write")).toBeLessThan(order.indexOf("reset"))
		})
	})

	describe("/new", () => {
		it("drops the conversation the same way", async () => {
			await api.handleSubmit("/new")

			expectConversationReset()
		})

		it("leaves the screen and the clear epoch alone", async () => {
			await api.handleSubmit("/new")

			expect(frames.join("")).not.toContain("\x1b[2J")
			expect(useUIStateStore.getState().transcriptClearEpoch).toBe(0)
		})
	})
})

// UI plan §4: /copy puts the last answer (or its last code block) on the
// clipboard with OSC 52; /export writes the transcript to a Markdown file.
describe("useTaskSubmit messages typed during a task", () => {
	let api: UseTaskSubmitReturn
	let sendToExtension: ReturnType<typeof vi.fn<(message: WebviewMessage) => void>>

	function Harness() {
		api = useTaskSubmit({
			...idleHost,
			sendToExtension,
			runTask: vi.fn(async () => undefined),
			resetTranscript: vi.fn(),
			permissionMode: "ask",
			onPermissionModeChange: vi.fn(),
		})
		return <Text>harness</Text>
	}

	beforeEach(() => {
		useCLIStore.getState().reset()
		useUIStateStore.setState(useUIStateStore.getInitialState())
		sendToExtension = vi.fn()
		useCLIStore.getState().setHasStartedTask(true)
	})

	// A task waiting for its subagents (wait_for_subagents) listens to its
	// message queue: the message must land there to be answered right away.
	it("queues a message typed while the task works and shows it in the transcript", async () => {
		render(<Harness />)
		await api.handleSubmit("how far are the subagents?")

		expect(sendToExtension).toHaveBeenCalledWith({ type: "queueMessage", text: "how far are the subagents?" })
		// The core echoes it as user_feedback once the task takes it; the reducer skips that echo.
		expect(useCLIStore.getState().messages).toMatchObject([
			{ role: "user", content: "how far are the subagents?", awaitsEcho: true },
		])
	})

	it("expects no echo of a new task's prompt (the core says it as the task text)", async () => {
		useCLIStore.getState().setHasStartedTask(false)
		render(<Harness />)
		await api.handleSubmit("start here")

		expect(useCLIStore.getState().messages).toMatchObject([
			{ role: "user", content: "start here", awaitsEcho: false },
		])
	})

	it("answers the completion of a finished task with the message", async () => {
		useCLIStore.getState().setComplete(true)
		render(<Harness />)
		await api.handleSubmit("one more thing")

		expect(sendToExtension).toHaveBeenCalledWith({
			type: "askResponse",
			askResponse: "messageResponse",
			text: "one more thing",
		})
		expect(useCLIStore.getState().isComplete).toBe(false)
	})
})

describe("useTaskSubmit approvals", () => {
	it.each([
		["handleApprove", "yesButtonClicked"],
		["handleReject", "noButtonClicked"],
	] as const)("%s answers the ask with %s", (handler, askResponse) => {
		const sendToExtension = vi.fn<(message: WebviewMessage) => void>()
		let api: UseTaskSubmitReturn | undefined
		function Harness() {
			api = useTaskSubmit({
				...idleHost,
				sendToExtension,
				runTask: vi.fn(async () => undefined),
				resetTranscript: vi.fn(),
				permissionMode: "ask",
				onPermissionModeChange: vi.fn(),
			})
			return <Text>harness</Text>
		}
		useCLIStore.getState().reset()
		useCLIStore.getState().setPendingAsk({ id: "1", type: "command", content: "ls" })
		render(<Harness />)

		api![handler]()

		expect(sendToExtension).toHaveBeenCalledWith({ type: "askResponse", askResponse })
		expect(useCLIStore.getState().pendingAsk).toBeNull()
		expect(useCLIStore.getState().isLoading).toBe(true)
	})

	it("ignores handleApprove/handleReject when there is no pendingAsk", () => {
		const sendToExtension = vi.fn<(message: WebviewMessage) => void>()
		let api: UseTaskSubmitReturn | undefined
		function Harness() {
			api = useTaskSubmit({
				...idleHost,
				sendToExtension,
				runTask: vi.fn(async () => undefined),
				resetTranscript: vi.fn(),
				permissionMode: "ask",
				onPermissionModeChange: vi.fn(),
			})
			return <Text>harness</Text>
		}
		useCLIStore.getState().reset()
		render(<Harness />)

		api!.handleApprove()
		api!.handleReject()

		expect(sendToExtension).not.toHaveBeenCalled()
	})
})

describe("useTaskSubmit /copy and /export", () => {
	let api: UseTaskSubmitReturn
	let sendToExtension: ReturnType<typeof vi.fn<(message: WebviewMessage) => void>>
	let runTask: ReturnType<typeof vi.fn<(prompt: string) => Promise<void>>>
	let frames: string[]
	let workspace: string

	function Harness() {
		api = useTaskSubmit({
			...idleHost,
			sendToExtension,
			runTask,
			resetTranscript: () => {},
			permissionMode: "ask",
			onPermissionModeChange: vi.fn(),
			workspacePath: workspace,
		})
		return <Text>harness</Text>
	}

	const systemMessages = () =>
		useCLIStore
			.getState()
			.messages.filter((m) => m.role === "system")
			.map((m) => m.content)

	beforeEach(() => {
		workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cli-export-test-"))
		useCLIStore.getState().reset()
		sendToExtension = vi.fn()
		runTask = vi.fn(async () => undefined)
		useCLIStore.getState().setHasStartedTask(true)
		useCLIStore.getState().addMessage({ id: "u1", role: "user", content: "Show the build command" })
		useCLIStore.getState().addMessage({ id: "a1", role: "assistant", content: "Use:\n```sh\npnpm build\n```" })
		frames = render(<Harness />).frames
	})

	afterEach(() => {
		fs.rmSync(workspace, { recursive: true, force: true })
	})

	it("/copy sends the last answer as OSC 52 and says how much was copied", async () => {
		await api.handleSubmit("/copy")

		const encoded = Buffer.from("Use:\n```sh\npnpm build\n```", "utf8").toString("base64")
		expect(frames.join("")).toContain(`]52;c;${encoded}`)
		expect(systemMessages().at(-1)).toMatch(/Copied the last answer/)
		expect(systemMessages().at(-1)).toContain("OSC 52")
		expect(sendToExtension).not.toHaveBeenCalled()
		expect(runTask).not.toHaveBeenCalled()
	})

	it("/copy code sends only the last code block", async () => {
		await api.handleSubmit("/copy code")

		expect(frames.join("")).toContain(`]52;c;${Buffer.from("pnpm build", "utf8").toString("base64")}`)
		expect(systemMessages().at(-1)).toMatch(/Copied the last code block/)
	})

	it("/copy with nothing to copy says so and writes no escape", async () => {
		useCLIStore.getState().reset()

		await api.handleSubmit("/copy")

		expect(frames.join("")).not.toContain("]52;")
		expect(systemMessages().at(-1)).toMatch(/nothing to copy/i)
	})

	it("/export writes the transcript as Markdown into the workspace and prints the path", async () => {
		await api.handleSubmit("/export")

		const files = fs.readdirSync(workspace).filter((name) => name.endsWith(".md"))
		expect(files).toHaveLength(1)
		const file = path.join(workspace, files[0]!)
		const markdown = fs.readFileSync(file, "utf8")
		expect(markdown).toContain("## You\n\nShow the build command")
		expect(markdown).toContain("pnpm build")
		expect(systemMessages().at(-1)).toContain(file)
		expect(runTask).not.toHaveBeenCalled()
		if (process.platform !== "win32") {
			expect(fs.statSync(file).mode & 0o777).toBe(0o600)
		}
	})

	it("/export <file> writes to that file relative to the workspace and never overwrites", async () => {
		await api.handleSubmit("/export notes/chat.md")

		const file = path.join(workspace, "notes", "chat.md")
		expect(fs.existsSync(file)).toBe(true)
		expect(systemMessages().at(-1)).toContain(file)

		await api.handleSubmit("/export notes/chat.md")
		expect(systemMessages().at(-1)).toMatch(/already exists/)
	})
})

describe("useTaskSubmit /login and /logout", () => {
	let api: UseTaskSubmitReturn
	let sent: WebviewMessage[]
	let events: EventEmitter
	let runTask: ReturnType<typeof vi.fn<(prompt: string) => Promise<void>>>

	/** The running extension: answers the exchange and the sign-out with a success. */
	const channel: CloudAuthChannel = {
		send: (message) => {
			sent.push(message)

			if (message.type === "rooCloudManualUrl" || message.type === "rooCloudSignOut") {
				setTimeout(
					() => events.emit("message", { type: "cloudAuthResult", text: message.type, success: true }),
					0,
				)
			}
		},
		onMessage: (listener) => {
			events.on("message", listener)
			return () => events.off("message", listener)
		},
		onOpenExternal: () => () => {},
	}

	function Harness({ cloudAuth }: { cloudAuth: CloudAuthChannel }) {
		api = useTaskSubmit({
			...idleHost,
			sendToExtension: vi.fn(),
			runTask,
			resetTranscript: () => {},
			permissionMode: "ask",
			onPermissionModeChange: () => {},
			cloudAuth,
		})
		return <Text>harness</Text>
	}

	const systemMessages = () =>
		useCLIStore
			.getState()
			.messages.filter((message) => message.role === "system")
			.map((message) => message.content)

	beforeEach(() => {
		useCLIStore.getState().reset()
		sent = []
		events = new EventEmitter()
		runTask = vi.fn(async () => undefined)
	})

	it("/login <address> completes the sign-in in the background and reports it, never reaching the model", async () => {
		render(<Harness cloudAuth={channel} />)
		const address = "http://127.0.0.1:53682/auth/clerk/callback?code=t&state=s"

		await api.handleSubmit(`/login ${address}`)

		await vi.waitFor(() => expect(systemMessages().at(-1)).toContain("Signed in to Tumble Code Cloud."))
		expect(sent).toEqual([{ type: "rooCloudManualUrl", text: address }])
		expect(runTask).not.toHaveBeenCalled()
		expect(useCLIStore.getState().messages.filter((message) => message.role === "user")).toEqual([])
	})

	it("/logout signs out and reports it", async () => {
		render(<Harness cloudAuth={channel} />)

		await api.handleSubmit("/logout")

		await vi.waitFor(() => expect(systemMessages().at(-1)).toBe("Signed out from Tumble Code Cloud."))
		expect(sent).toEqual([{ type: "rooCloudSignOut" }])
	})
})

describe("useTaskSubmit /model", () => {
	let api: UseTaskSubmitReturn
	let sendToExtension: ReturnType<typeof vi.fn<(message: WebviewMessage) => void>>
	let runTask: ReturnType<typeof vi.fn<(prompt: string) => Promise<void>>>
	let switchProfile: ReturnType<typeof vi.fn<(mode: string, name: string) => Promise<ProfileSwitch>>>

	function Harness() {
		api = useTaskSubmit({
			...idleHost,
			sendToExtension,
			runTask,
			resetTranscript: () => {},
			permissionMode: "ask",
			onPermissionModeChange: () => {},
			mode: "code",
			runningProfile: "main",
			switchProfile,
		})
		return <Text>harness</Text>
	}

	const lastMessage = () => useCLIStore.getState().messages.at(-1)?.content
	const main = { id: "1", name: "main", apiProvider: "anthropic" as const }
	const savedLine = `code mode now runs profile local (GLM-5.3), saved in ${getSettingsPath()}.`

	beforeEach(() => {
		useCLIStore.getState().reset()
		useCLIStore.getState().setProfiles({
			currentApiConfigName: "main",
			listApiConfigMeta: [main, { id: "2", name: "local", apiProvider: "openai", modelId: "GLM-5.3" }],
		})
		useUIStateStore.setState(useUIStateStore.getInitialState())
		sendToExtension = vi.fn()
		runTask = vi.fn(async () => undefined)
		switchProfile = vi.fn(async (_mode: string, name: string) => ({
			profile: { name, settings: { apiProvider: "openai" as const, openAiModelId: "GLM-5.3" } },
			saved: true,
		}))
	})

	describe("typed", () => {
		beforeEach(() => {
			render(<Harness />)
		})

		it("opens the profile list without printing, switching or reaching the model", async () => {
			await api.handleSubmit("/model")

			expect(useUIStateStore.getState().showModelPicker).toBe(true)
			expect(useCLIStore.getState().messages).toEqual([])
			expect(switchProfile).not.toHaveBeenCalled()
			expect(sendToExtension).not.toHaveBeenCalled()
			expect(runTask).not.toHaveBeenCalled()
		})

		it.each([
			[true, savedLine],
			[false, "Every mode now runs profile local (GLM-5.3) for the rest of this session"],
		])("switches the profile of the current mode and says where it lives (saved: %s)", async (saved, line) => {
			switchProfile.mockResolvedValue({
				profile: { name: "local", settings: { apiProvider: "openai", openAiModelId: "GLM-5.3" } },
				saved,
			})

			await api.handleSubmit("/model local")

			expect(switchProfile).toHaveBeenCalledWith("code", "local")
			expect(runTask).not.toHaveBeenCalled()
			expect(sendToExtension).not.toHaveBeenCalled()
			expect(lastMessage()).toContain(line)
		})

		it("does nothing for the profile already running", async () => {
			await api.handleSubmit("/model main")

			expect(switchProfile).not.toHaveBeenCalled()
			expect(lastMessage()).toBe("code mode already runs profile main.")
		})

		it("names the error of a failed switch", async () => {
			switchProfile.mockRejectedValue(new Error('no profile named "gone"'))

			await api.handleSubmit("/model gone")

			expect(lastMessage()).toBe('Could not switch the profile: no profile named "gone"')
		})
	})

	it("prints the list instead of opening a choice of only the running profile", async () => {
		useCLIStore.getState().setProfiles({ currentApiConfigName: "main", listApiConfigMeta: [main] })
		render(<Harness />)

		await api.handleSubmit("/model")

		expect(useUIStateStore.getState().showModelPicker).toBe(false)
		expect(lastMessage()).toContain("code mode runs profile main (anthropic), the only one in")
	})

	describe("picked from the list", () => {
		beforeEach(() => {
			render(<Harness />)
			useUIStateStore.getState().setShowModelPicker(true)
		})

		it("switches exactly like the typed command, with the same confirmation, and closes the list", async () => {
			api.pickProfile("local")
			expect(useUIStateStore.getState().showModelPicker).toBe(false)
			await vi.waitFor(() => expect(lastMessage()).toBe(savedLine))

			expect(switchProfile).toHaveBeenCalledWith("code", "local")
		})

		it("closes with nothing changed and nothing printed on the profile already running", () => {
			api.pickProfile("main")

			expect(useUIStateStore.getState().showModelPicker).toBe(false)
			expect(switchProfile).not.toHaveBeenCalled()
			expect(useCLIStore.getState().messages).toEqual([])
		})
	})
})
