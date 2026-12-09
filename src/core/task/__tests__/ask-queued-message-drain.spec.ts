import { Task } from "../Task"
import { TaskAskSay } from "../TaskAskSay"
import { MessageQueueService } from "../../message-queue/MessageQueueService"

// Keep this test focused: a message queued before or while Task.ask() blocks
// is consumed and used to fulfill the ask.

function makeTask() {
	const task = Object.create(Task.prototype) as Task
	;(task as any).abort = false
	;(task as any).clineMessages = []
	;(task as any).askResponse = undefined
	;(task as any).askResponseText = undefined
	;(task as any).askResponseImages = undefined
	;(task as any).lastMessageTs = undefined
	;(task as any).taskId = "test-task-id"
	;(task as any).instanceId = "test-instance-id"
	;(task as any).idleAsk = undefined
	;(task as any).resumableAsk = undefined
	;(task as any).interactiveAsk = undefined
	;(task as any).autoApprovalTimeoutRef = undefined
	;(task as any).messageQueueService = new MessageQueueService()

	// Minimal stubs used by ask() - these are now delegated via history
	const history = {
		addToClineMessages: vi.fn(async () => {}),
		saveClineMessages: vi.fn(async () => {}),
		flushClineMessages: vi.fn(async () => true),
		updateClineMessage: vi.fn(async () => {}),
		findMessageByTimestamp: vi.fn(() => undefined),
	}
	;(task as any).history = history
	;(task as any).checkpointSave = vi.fn(async () => {})
	;(task as any).restartModeBudget = vi.fn()
	;(task as any).emit = vi.fn()
	;(task as any).providerRef = { deref: () => undefined }

	// Initialize TaskAskSay with the task-like object as the access interface
	// so that property reads/writes in TaskAskSay go through the live task object
	;(task as any).askSay = new TaskAskSay(task as any)
	return { task, history, queue: (task as any).messageQueueService as MessageQueueService }
}

describe("Task.ask queued message drain", () => {
	it("consumes queued message while blocked on followup ask", async () => {
		const { task, queue } = makeTask()

		const askPromise = task.ask("followup", "Q?", false)

		// Simulate webview queuing the user's selection text while the ask is pending.
		queue.addMessage("picked answer")

		const result = await askPromise
		expect(result.response).toBe("messageResponse")
		expect(result.text).toBe("picked answer")
	})

	// A message typed (or sent from the cloud web page) while the task worked:
	// the completion takes it at once, so no client may take the task as done.
	it("writes an ask that takes a message queued before it as answered", async () => {
		const { task, history, queue } = makeTask()
		queue.addMessage("one more thing")

		const result = await task.ask("completion_result", "", false)

		expect(result).toMatchObject({ response: "messageResponse", text: "one more thing" })
		expect(history.addToClineMessages).toHaveBeenCalledWith(
			expect.objectContaining({ ask: "completion_result", isAnswered: true }),
		)
	})

	it("does not consume queued messages for command_output asks", async () => {
		const { task, queue } = makeTask()

		const askPromise = task.ask("command_output", "command is still running...", false)
		queue.addMessage("1+1=?")

		setTimeout(() => {
			task.approveAsk()
		}, 0)

		const result = await askPromise

		expect(result.response).toBe("yesButtonClicked")
		expect(result.text).toBeUndefined()
		expect(queue.isEmpty()).toBe(false)
		expect(queue.messages[0]?.text).toBe("1+1=?")
	})
})
