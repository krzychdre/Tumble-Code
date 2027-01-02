// pnpm --filter tumble-code test core/webview/__tests__/WebviewStatePusher.spec.ts

import type { ClineMessage, ExtensionMessage } from "@tumble-code/types"
import type { Task } from "../../task/Task"
import type { WebviewStatePush } from "../ProviderStateBuilder"
import { WebviewStatePusher } from "../WebviewStatePusher"

function makeState(overrides: Partial<WebviewStatePush> = {}): WebviewStatePush {
	return {
		version: "1.0.0",
		clineMessages: [],
		clineMessagesSeq: 1,
		taskHistory: [],
		mode: "code",
		mcpServers: [],
		codebaseIndexModels: { ollama: {}, openai: {} },
		customSoundUris: { notification: "vscode-resource:/n.mp3" },
		openAiCodexIsAuthenticated: true,
		...overrides,
	} as WebviewStatePush
}

describe("WebviewStatePusher", () => {
	it("requests incremental state and strips redundant fields on postClineMessageAdded", async () => {
		const msg1: ClineMessage = { ts: 1, type: "say", say: "text", text: "one" }
		const msg2: ClineMessage = { ts: 2, type: "say", say: "text", text: "two" }
		const task = { taskId: "t1", clineMessages: [msg1] }
		const posted: ExtensionMessage[] = []
		const getStateToPostToWebview = vi.fn(async () => makeState({ clineMessages: task.clineMessages }))

		const pusher = new WebviewStatePusher({
			getStateToPostToWebview,
			postMessageToWebview: async (m) => {
				posted.push(m)
			},
			getCurrentTask: () => task as unknown as Task,
			hasView: () => true,
		})

		pusher.setWebviewAcceptsMessageAdded(true)
		await pusher.postStateToWebview()

		task.clineMessages.push(msg2)
		const sentAlone = await pusher.postClineMessageAdded(task, msg2)

		expect(sentAlone).toBe(true)
		expect(getStateToPostToWebview).toHaveBeenLastCalledWith({ includeTaskHistory: false, incremental: true })

		const added = posted.find((m) => m.type === "messageAdded")
		expect(added).toBeDefined()
		for (const omitted of [
			"clineMessages",
			"clineMessagesSeq",
			"taskHistory",
			"mcpServers",
			"codebaseIndexModels",
			"customSoundUris",
			"openAiCodexIsAuthenticated",
		]) {
			expect(added!.state).not.toHaveProperty(omitted)
		}
		expect(added!.state?.mode).toBe("code")
	})

	it("clears viewClineMessages when the active task is cleared", async () => {
		const msg1: ClineMessage = { ts: 1, type: "say", say: "text", text: "one" }
		const msg2: ClineMessage = { ts: 2, type: "say", say: "text", text: "two" }
		const task = { taskId: "t1", clineMessages: [msg1] }
		let currentTask: typeof task | undefined = task
		const posted: ExtensionMessage[] = []

		const pusher = new WebviewStatePusher({
			getStateToPostToWebview: async () =>
				makeState({ clineMessages: currentTask ? currentTask.clineMessages : [] }),
			postMessageToWebview: async (m) => {
				posted.push(m)
			},
			getCurrentTask: () => currentTask as unknown as Task | undefined,
			hasView: () => true,
		})

		pusher.setWebviewAcceptsMessageAdded(true)
		await pusher.postStateToWebview()
		expect((pusher as unknown as { viewClineMessages?: unknown }).viewClineMessages).toBeDefined()

		// Simulate clearTask() followed by postStateToWebview()
		currentTask = undefined
		await pusher.postStateToWebview()
		expect((pusher as unknown as { viewClineMessages?: unknown }).viewClineMessages).toBeUndefined()

		// Even if the old task reference later attempts postEditedClineMessage, it is dropped
		// and viewClineMessages stays cleared.
		posted.length = 0
		task.clineMessages.push(msg2)
		await pusher.postEditedClineMessage(task, msg2)
		expect(posted).toEqual([])
		expect((pusher as unknown as { viewClineMessages?: unknown }).viewClineMessages).toBeUndefined()
	})

	it("clears viewClineMessages when there is no active task during postStateToWebviewWithoutClineMessages or postClineMessageAdded", async () => {
		const msg1: ClineMessage = { ts: 1, type: "say", say: "text", text: "one" }
		const task = { taskId: "t1", clineMessages: [msg1] }
		let currentTask: typeof task | undefined = task

		const pusher = new WebviewStatePusher({
			getStateToPostToWebview: async () => makeState({ clineMessages: currentTask?.clineMessages ?? [] }),
			postMessageToWebview: async () => {},
			getCurrentTask: () => currentTask as unknown as Task | undefined,
			hasView: () => true,
		})

		pusher.setWebviewAcceptsMessageAdded(true)
		await pusher.postStateToWebview()
		expect((pusher as unknown as { viewClineMessages?: unknown }).viewClineMessages).toBeDefined()

		currentTask = undefined
		await pusher.postStateToWebviewWithoutClineMessages()
		expect((pusher as unknown as { viewClineMessages?: unknown }).viewClineMessages).toBeUndefined()

		// Also cleared by postClineMessageAdded when task was cleared without a prior push
		currentTask = task
		await pusher.postStateToWebview()
		expect((pusher as unknown as { viewClineMessages?: unknown }).viewClineMessages).toBeDefined()
		currentTask = undefined
		const sent = await pusher.postClineMessageAdded(task, msg1)
		expect(sent).toBe(false)
		expect((pusher as unknown as { viewClineMessages?: unknown }).viewClineMessages).toBeUndefined()
	})

	it("does not retain a previous task's array if getCurrentTask changes while building state", async () => {
		const oldTask = {
			taskId: "old",
			clineMessages: [{ ts: 1, type: "say", say: "text", text: "old" }] as ClineMessage[],
		}
		let currentTask: typeof oldTask | undefined = oldTask
		let releaseBuild!: (state: WebviewStatePush) => void

		const pusher = new WebviewStatePusher({
			getStateToPostToWebview: () => new Promise((resolve) => (releaseBuild = resolve)),
			postMessageToWebview: async () => {},
			getCurrentTask: () => currentTask as unknown as Task | undefined,
			hasView: () => true,
		})

		pusher.setWebviewAcceptsMessageAdded(true)
		const pushPromise = pusher.postStateToWebview()
		currentTask = undefined
		releaseBuild(makeState({ clineMessages: oldTask.clineMessages }))
		await pushPromise

		expect((pusher as unknown as { viewClineMessages?: unknown }).viewClineMessages).toBeUndefined()
	})
})
