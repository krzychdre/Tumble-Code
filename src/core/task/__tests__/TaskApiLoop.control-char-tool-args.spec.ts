import { CONTROL_CHAR_TOOL_ARGS_RETRY_HINT, TaskApiLoop } from "../TaskApiLoop"
import { logger } from "../../../utils/logging"

function makeLoop(options: { autoApprovalEnabled?: boolean; isBackground?: boolean } = {}) {
	const access: any = {
		taskId: "task-1",
		instanceId: "inst-1",
		isBackground: options.isBackground ?? false,
		abort: false,
		abandoned: false,
		apiConfiguration: { apiProvider: "openai" },
		api: {
			getModel: vi.fn().mockReturnValue({ id: "test-model", info: {} }),
			countTokens: vi.fn().mockResolvedValue(0),
			createMessage: vi.fn(),
			cancelRequest: vi.fn(),
		},
		apiConversationHistory: [],
		clineMessages: [],
		microcompactStrippedTokens: 0,
		skipPrevResponseIdOnce: false,
		providerRef: {
			deref: () => ({ getState: async () => ({ autoApprovalEnabled: options.autoApprovalEnabled ?? true }) }),
		},
		getTaskMode: async () => "code",
		getTokenUsage: () => ({ contextTokens: 0 }),
		combineMessages: (messages: unknown[]) => messages,
		autoApprovalHandler: { checkAutoApprovalLimits: vi.fn().mockResolvedValue({ shouldProceed: true }) },
		askSay: {
			ask: vi.fn().mockResolvedValue({ response: "noButtonClicked" }),
			say: vi.fn().mockResolvedValue(undefined),
		},
		abortTask: vi.fn(async () => {
			access.abort = true
		}),
	}
	const loop = new TaskApiLoop(access)
	const backoff = vi.spyOn((loop as any).retryHandler, "backoffAndAnnounce").mockResolvedValue(undefined)
	return { loop: loop as any, access, backoff }
}

function controlCharError(detail = "Bad control character in string literal in JSON at position 42"): Error {
	return new Error(`Tool arguments are not valid JSON: ${detail}`)
}

function hintBlocks(content: any[]): any[] {
	return content.filter((block) => block.type === "text" && block.text === CONTROL_CHAR_TOOL_ARGS_RETRY_HINT)
}

describe("TaskApiLoop: control-character tool argument errors (C3)", () => {
	beforeEach(() => {
		vi.spyOn(logger, "info").mockImplementation(() => {})
		vi.spyOn(logger, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("first occurrence injects one formatting hint and preserves tool_use/tool_result history structure", async () => {
		const { loop, access, backoff } = makeLoop()
		const toolResult = { type: "tool_result", tool_use_id: "call_1", content: "ok" }
		const userContent = [toolResult]
		access.apiConversationHistory.push(
			{ role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read_file", input: {} }] },
			{ role: "user", content: userContent },
		)
		const stack: any[] = []
		const error = controlCharError()

		const result = await loop.handleStreamError(error, vi.fn(), { retryAttempt: 0 }, userContent, stack)

		expect(result).toBe("continue")
		expect(backoff).toHaveBeenCalledTimes(1)
		expect(access.askSay.ask).not.toHaveBeenCalled()
		expect(stack).toHaveLength(1)
		expect(stack[0].userMessageWasRemoved).toBe(true)
		expect(stack[0].previousError).toBe(error)
		expect(stack[0].userContent[0]).toEqual(toolResult)
		expect(hintBlocks(stack[0].userContent)).toHaveLength(1)
		// Original userContent array is not mutated; trailing user message was popped so retry replaces it cleanly.
		expect(userContent).toHaveLength(1)
		expect(access.apiConversationHistory).toHaveLength(1)
		expect(access.apiConversationHistory[0].role).toBe("assistant")
	})

	it("does not pop assistant messages when history does not end with a user message", async () => {
		const { loop, access } = makeLoop()
		const userContent = [{ type: "text", text: "go" }]
		access.apiConversationHistory.push({ role: "assistant", content: [{ type: "text", text: "earlier" }] })
		const stack: any[] = []

		const result = await loop.handleStreamError(
			controlCharError(),
			vi.fn(),
			{ retryAttempt: 0 },
			userContent,
			stack,
		)

		expect(result).toBe("continue")
		expect(stack[0].userMessageWasRemoved).toBe(false)
		expect(hintBlocks(stack[0].userContent)).toHaveLength(1)
		expect(access.apiConversationHistory).toHaveLength(1)
	})

	it("immediate recurrence in foreground asks user instead of blindly retrying (even if position changed)", async () => {
		const { loop, access, backoff } = makeLoop()
		const firstError = controlCharError("Bad control character at position 42")
		const secondError = controlCharError("Bad control character at position 87")
		const firstStack: any[] = []
		const userContent = [{ type: "text", text: "write the file" }]
		access.apiConversationHistory.push({ role: "user", content: userContent })

		await loop.handleStreamError(firstError, vi.fn(), { retryAttempt: 0 }, userContent, firstStack)
		expect(backoff).toHaveBeenCalledTimes(1)

		// Simulate the retry having re-added the user message before the second failure
		access.apiConversationHistory.push({ role: "user", content: firstStack[0].userContent })
		const secondStack: any[] = []
		const result = await loop.handleStreamError(
			secondError,
			vi.fn(),
			firstStack[0],
			firstStack[0].userContent,
			secondStack,
		)

		expect(result).toBe("return_true")
		expect(secondStack).toEqual([])
		expect(backoff).toHaveBeenCalledTimes(1)
		expect(access.askSay.ask).toHaveBeenCalledWith("api_req_failed", secondError.message)
	})

	it("immediate recurrence with manual Retry keeps a single deduplicated hint and clears previousError", async () => {
		const { loop, access, backoff } = makeLoop()
		access.askSay.ask.mockResolvedValue({ response: "yesButtonClicked" })
		const firstError = controlCharError("Bad control character at position 10")
		const secondError = controlCharError("Bad control character at position 20")
		const firstStack: any[] = []
		const userContent = [{ type: "text", text: "go" }]
		access.apiConversationHistory.push({ role: "user", content: userContent })

		await loop.handleStreamError(firstError, vi.fn(), { retryAttempt: 0 }, userContent, firstStack)
		access.apiConversationHistory.push({ role: "user", content: firstStack[0].userContent })

		const secondStack: any[] = []
		const result = await loop.handleStreamError(
			secondError,
			vi.fn(),
			firstStack[0],
			firstStack[0].userContent,
			secondStack,
		)

		expect(result).toBe("continue")
		expect(backoff).toHaveBeenCalledTimes(1)
		expect(access.askSay.say).toHaveBeenCalledWith("api_req_retried")
		expect(secondStack).toHaveLength(1)
		expect(secondStack[0].previousError).toBeUndefined()
		expect(secondStack[0].userMessageWasRemoved).toBe(true)
		expect(hintBlocks(secondStack[0].userContent)).toHaveLength(1)
		expect(access.apiConversationHistory).toEqual([])
	})

	it("immediate recurrence in a background task stops cleanly without asking or retrying", async () => {
		const { loop, access, backoff } = makeLoop({ isBackground: true })
		const firstError = controlCharError("Bad control character at position 1")
		const secondError = controlCharError("Bad control character at position 2")
		const firstStack: any[] = []
		const userContent = [{ type: "text", text: "go" }]
		access.apiConversationHistory.push({ role: "user", content: userContent })

		const first = await loop.handleStreamError(firstError, vi.fn(), { retryAttempt: 0 }, userContent, firstStack)
		expect(first).toBe("continue")
		expect(backoff).toHaveBeenCalledTimes(1)

		access.apiConversationHistory.push({ role: "user", content: firstStack[0].userContent })
		const secondStack: any[] = []
		const second = await loop.handleStreamError(
			secondError,
			vi.fn(),
			firstStack[0],
			firstStack[0].userContent,
			secondStack,
		)

		expect(second).toBe("return_true")
		expect(secondStack).toEqual([])
		expect(backoff).toHaveBeenCalledTimes(1)
		expect(access.askSay.ask).not.toHaveBeenCalled()
		expect(access.abortReason).toBe("streaming_failed")
		expect(access.abortTask).toHaveBeenCalledTimes(1)
		expect(access.apiFailureMessage).toContain("control character")
	})

	it("does not inject the hint for unrelated stream errors", async () => {
		const { loop, access } = makeLoop()
		const userContent = [{ type: "text", text: "go" }]
		access.apiConversationHistory.push({ role: "user", content: userContent })
		const stack: any[] = []

		const result = await loop.handleStreamError(
			new Error("socket hang up"),
			vi.fn(),
			{ retryAttempt: 0 },
			userContent,
			stack,
		)

		expect(result).toBe("continue")
		expect(hintBlocks(stack[0].userContent)).toHaveLength(0)
		expect(access.apiConversationHistory).toHaveLength(1)
	})
})
