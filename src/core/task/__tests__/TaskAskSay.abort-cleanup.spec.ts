// cd src && ./node_modules/.bin/vitest run core/task/__tests__/TaskAskSay.abort-cleanup.spec.ts

import { describe, it, expect, vi, afterEach } from "vitest"

import { TaskAskSay, type TaskAskSayAccess } from "../TaskAskSay"
import { MessageQueueService } from "../../message-queue/MessageQueueService"

vi.mock("../../auto-approval", () => ({
	checkAutoApproval: vi.fn().mockResolvedValue({ decision: "ask" }),
}))

describe("TaskAskSay.ask abort & timer cleanup", () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it("exits pWaitFor on abort, throws abort error, and clears pending timers", async () => {
		vi.useFakeTimers()

		const access = {
			taskId: "t1",
			instanceId: "i1",
			providerRef: { deref: () => undefined },
			abort: false,
			clineMessages: [],
			isBackground: true,
			cwd: "/workspace",
			lastMessageTs: undefined,
			askResponse: undefined,
			askResponseText: undefined,
			askResponseImages: undefined,
			idleAsk: undefined,
			resumableAsk: undefined,
			interactiveAsk: undefined,
			autoApprovalTimeoutRef: setTimeout(() => {}, 60_000),
			messageQueueService: new MessageQueueService(),
			history: {
				addToClineMessages: vi.fn().mockImplementation(async (msg: any) => {
					access.clineMessages.push(msg)
				}),
				updateClineMessage: vi.fn().mockResolvedValue(undefined),
				saveClineMessages: vi.fn().mockResolvedValue(undefined),
				flushClineMessages: vi.fn().mockResolvedValue(undefined),
				findMessageByTimestamp: vi.fn(),
			},
			emit: vi.fn(),
			checkpointSave: vi.fn().mockResolvedValue(undefined),
			submitUserMessage: vi.fn().mockResolvedValue(undefined),
			restartModeBudget: vi.fn(),
		} as unknown as TaskAskSayAccess

		const askSay = new TaskAskSay(access)
		const promise = askSay.ask("followup", "Wait for user")
		// Attach rejection handler before advancing timers so unhandled rejection never fires.
		const assertion = expect(promise).rejects.toThrow(/aborted/)

		// Abort while blocked inside pWaitFor.
		access.abort = true
		await vi.advanceTimersByTimeAsync(150)

		await assertion
		expect(access.autoApprovalTimeoutRef).toBeUndefined()
	})
})
