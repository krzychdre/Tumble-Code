import { describe, it, expect, vi, beforeEach, type Mock } from "vitest"

import { TaskBridgeCommandName, type TaskBridgeCommand } from "@tumble-code/types"

import { dispatchBridgeCommand } from "../commandHandlers.js"
import type { BridgeProvider, BridgeTask } from "../types.js"

function makeTask(): BridgeTask & {
	submitUserMessage: Mock
	handleWebviewAskResponse: Mock
} {
	return {
		taskId: "task-1",
		submitUserMessage: vi.fn(async () => {}),
		handleWebviewAskResponse: vi.fn(),
	}
}

function makeProvider(task: BridgeTask | undefined) {
	const setValue = vi.fn(async () => {})
	const provider: BridgeProvider = {
		findTask: (taskId: string) => (task?.taskId === taskId ? task : undefined),
		stopTask: vi.fn(async () => true),
		resumeTask: vi.fn(async () => true),
		startTask: vi.fn(async () => {}),
		postStateToWebview: vi.fn(async () => {}),
		contextProxy: { setValue },
	}
	return { provider, setValue }
}

const ts = 123

describe("dispatchBridgeCommand", () => {
	let task: ReturnType<typeof makeTask>
	let provider: BridgeProvider
	let setValue: Mock

	beforeEach(() => {
		task = makeTask()
		;({ provider, setValue } = makeProvider(task))
	})

	it("message → submitUserMessage with text/images/mode/profile", async () => {
		const cmd: TaskBridgeCommand = {
			type: TaskBridgeCommandName.Message,
			taskId: "task-1",
			payload: { text: "hello", images: ["data:img"], mode: "code", providerProfile: "default" },
			timestamp: ts,
		}
		await dispatchBridgeCommand(cmd, provider)
		expect(task.submitUserMessage).toHaveBeenCalledWith("hello", ["data:img"], "code", "default")
	})

	it("approve_ask → handleWebviewAskResponse('yesButtonClicked', …)", async () => {
		await dispatchBridgeCommand(
			{ type: TaskBridgeCommandName.ApproveAsk, taskId: "task-1", payload: { text: "ok" }, timestamp: ts },
			provider,
		)
		expect(task.handleWebviewAskResponse).toHaveBeenCalledWith("yesButtonClicked", "ok", undefined)
	})

	it("deny_ask → handleWebviewAskResponse('noButtonClicked', …)", async () => {
		await dispatchBridgeCommand(
			{ type: TaskBridgeCommandName.DenyAsk, taskId: "task-1", payload: {}, timestamp: ts },
			provider,
		)
		expect(task.handleWebviewAskResponse).toHaveBeenCalledWith("noButtonClicked", undefined, undefined)
	})

	it("stop_task → provider.stopTask(taskId) of the task it names", async () => {
		await dispatchBridgeCommand({ type: TaskBridgeCommandName.StopTask, taskId: "task-1", timestamp: ts }, provider)
		expect(provider.stopTask).toHaveBeenCalledTimes(1)
		expect(provider.stopTask).toHaveBeenCalledWith("task-1")
	})

	it("a message for a task this window does not run resumes that task with it", async () => {
		await dispatchBridgeCommand(
			{
				type: TaskBridgeCommandName.Message,
				taskId: "task-2",
				payload: { text: "hi", images: ["data:img"] },
				timestamp: ts,
			},
			provider,
		)
		await dispatchBridgeCommand(
			{ type: TaskBridgeCommandName.ApproveAsk, taskId: "task-2", payload: {}, timestamp: ts },
			provider,
		)
		expect(provider.resumeTask).toHaveBeenCalledWith("task-2", { text: "hi", images: ["data:img"] })
		expect(task.submitUserMessage).not.toHaveBeenCalled()
		expect(task.handleWebviewAskResponse).not.toHaveBeenCalled()
	})

	it("set_auto_approval → setValue per provided key, then a single postStateToWebview", async () => {
		await dispatchBridgeCommand(
			{
				type: TaskBridgeCommandName.SetAutoApproval,
				taskId: "task-1",
				payload: { autoApprovalEnabled: true, autoApprovalMode: "autonomous", alwaysAllowExecute: false },
				timestamp: ts,
			},
			provider,
		)
		expect(setValue).toHaveBeenCalledWith("autoApprovalEnabled", true)
		expect(setValue).toHaveBeenCalledWith("autoApprovalMode", "autonomous")
		expect(setValue).toHaveBeenCalledWith("alwaysAllowExecute", false)
		// Keys not in the payload must not be touched.
		expect(setValue).toHaveBeenCalledTimes(3)
		expect(provider.postStateToWebview).toHaveBeenCalledTimes(1)
	})

	it("set_auto_approval with empty payload does not push state", async () => {
		await dispatchBridgeCommand(
			{ type: TaskBridgeCommandName.SetAutoApproval, taskId: "task-1", payload: {}, timestamp: ts },
			provider,
		)
		expect(setValue).not.toHaveBeenCalled()
		expect(provider.postStateToWebview).not.toHaveBeenCalled()
	})

	it("resume_task → provider.resumeTask(taskId)", async () => {
		await dispatchBridgeCommand(
			{ type: TaskBridgeCommandName.ResumeTask, taskId: "task-hist", timestamp: ts },
			provider,
		)
		expect(provider.resumeTask).toHaveBeenCalledWith("task-hist")
	})

	it("start_task → provider.startTask(taskId, text)", async () => {
		await dispatchBridgeCommand(
			{ type: TaskBridgeCommandName.StartTask, taskId: "task-new", payload: { text: "fix it" }, timestamp: ts },
			provider,
		)
		expect(provider.startTask).toHaveBeenCalledWith("task-new", "fix it")
	})

	it("start_task forwards validated mode, profileName, images, and targetClient", async () => {
		const png =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
		await dispatchBridgeCommand(
			{
				type: TaskBridgeCommandName.StartTask,
				taskId: "task-rich",
				payload: {
					text: "review screenshot",
					mode: "architect",
					profileName: "Work GPT",
					images: [png],
					targetClient: "vscode",
				},
				timestamp: ts,
			},
			provider,
		)
		expect(provider.startTask).toHaveBeenCalledWith("task-rich", "review screenshot", {
			mode: "architect",
			profileName: "Work GPT",
			images: [png],
			targetClient: "vscode",
		})
	})

	it.each([
		["bad mode uppercase", { text: "go", mode: "Code" }],
		["bad mode spaces", { text: "go", mode: "my mode" }],
		["profile control chars", { text: "go", profileName: "bad\x00name" }],
		["profile too long", { text: "go", profileName: "a".repeat(129) }],
		["disallowed svg mime", { text: "go", images: ["data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="] }],
		["disallowed html mime", { text: "go", images: ["data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4="] }],
		[
			"too many images",
			{
				text: "go",
				images: Array.from(
					{ length: 5 },
					() =>
						"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
				),
			},
		],
		[
			"oversized single image",
			{
				text: "go",
				images: [`data:image/png;base64,${"A".repeat(2 * 1024 * 1024 + 4)}`],
			},
		],
	])("start_task rejects %s", async (_label, payload) => {
		await expect(
			dispatchBridgeCommand(
				{
					type: TaskBridgeCommandName.StartTask,
					taskId: "task-bad",
					payload: payload as Extract<
						TaskBridgeCommand,
						{ type: TaskBridgeCommandName.StartTask }
					>["payload"],
					timestamp: ts,
				},
				provider,
			),
		).rejects.toThrow(/Invalid start_task payload/)
		expect(provider.startTask).not.toHaveBeenCalled()
	})

	it("live-task commands no-op (no throw) when nothing runs the task", async () => {
		const { provider: empty } = makeProvider(undefined)
		await expect(
			dispatchBridgeCommand(
				{ type: TaskBridgeCommandName.ApproveAsk, taskId: "x", payload: {}, timestamp: ts },
				empty,
			),
		).resolves.toBeUndefined()
	})
})
