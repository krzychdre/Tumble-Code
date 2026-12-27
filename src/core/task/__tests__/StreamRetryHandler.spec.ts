import { type Anthropic } from "@anthropic-ai/sdk"

import { logger } from "../../../utils/logging"
import { formatResponse } from "../../prompts/responses"
import { CONTROL_CHAR_TOOL_ARGS_RETRY_HINT, type RetryHandler } from "../RetryHandler"
import {
	StreamRetryHandler,
	type LastRequestToolsSnapshot,
	type StackItem,
	type StreamRetryAccess,
} from "../StreamRetryHandler"
import type { Task } from "../Task"

function makeHandler(
	options: {
		autoApprovalEnabled?: boolean
		isBackground?: boolean
		mode?: string
		lastRequestTools?: LastRequestToolsSnapshot
	} = {},
) {
	let currentMode = options.mode ?? "orchestrator"
	const toolsSnapshot: LastRequestToolsSnapshot = options.lastRequestTools ?? {
		lastRequestToolsMode: "orchestrator",
		lastRequestToolNames: ["read_file", "attempt_completion"],
	}

	const access: StreamRetryAccess = {
		taskId: "task-1",
		instanceId: "inst-1",
		isBackground: options.isBackground ?? false,
		abort: false,
		abandoned: false,
		apiConversationHistory: [],
		consecutiveNoAssistantMessagesCount: 0,
		providerRef: {
			deref: () =>
				({
					getState: async () => ({ autoApprovalEnabled: options.autoApprovalEnabled ?? true }),
				}) as any,
		} as any,
		history: {
			addToApiConversationHistory: vi.fn(async (message: unknown) => {
				access.apiConversationHistory.push(message as any)
			}),
		} as any,
		askSay: {
			ask: vi.fn().mockResolvedValue({ response: "noButtonClicked" }),
			say: vi.fn().mockResolvedValue(undefined),
		} as any,
		getTaskMode: async () => currentMode,
		abortTask: vi.fn(async () => {
			access.abort = true
		}),
	}

	const retryHandler = {
		endTaskOnTerminalStreamError: vi.fn().mockResolvedValue("continue"),
		backoffAndAnnounce: vi.fn().mockResolvedValue(undefined),
	} as unknown as RetryHandler

	const handler = new StreamRetryHandler(
		access,
		retryHandler,
		() => access as unknown as Task,
		() => toolsSnapshot,
	)

	return {
		handler,
		access,
		retryHandler,
		toolsSnapshot,
		setMode(mode: string) {
			currentMode = mode
		},
	}
}

function controlCharError(detail = "Bad control character in string literal in JSON at position 42"): Error {
	return new Error(`Tool arguments are not valid JSON: ${detail}`)
}

describe("StreamRetryHandler", () => {
	beforeEach(() => {
		vi.spyOn(logger, "info").mockImplementation(() => {})
		vi.spyOn(logger, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	describe("withEmptyResponseRetryNote", () => {
		it("deduplicates earlier retry notes without mutating input", async () => {
			const { handler } = makeHandler({
				mode: "orchestrator",
				lastRequestTools: {
					lastRequestToolsMode: "orchestrator",
					lastRequestToolNames: ["read_file", "attempt_completion"],
				},
			})
			const original: Anthropic.Messages.ContentBlockParam[] = [
				{ type: "text", text: "first" },
				{ type: "text", text: formatResponse.emptyResponseRetryNote(["old_tool"]) },
				{ type: "text", text: "second" },
			]

			const result = await handler.withEmptyResponseRetryNote(original)

			expect(original).toHaveLength(3)
			expect(result).toHaveLength(3)
			expect(result[0]).toEqual({ type: "text", text: "first" })
			expect(result[1]).toEqual({ type: "text", text: "second" })
			expect(result[2]).toEqual({
				type: "text",
				text: formatResponse.emptyResponseRetryNote(["read_file", "attempt_completion"]),
			})
		})

		it("omits stale tool names when the task mode changed", async () => {
			const { handler, setMode } = makeHandler({
				mode: "orchestrator",
				lastRequestTools: {
					lastRequestToolsMode: "orchestrator",
					lastRequestToolNames: ["new_task", "attempt_completion"],
				},
			})
			setMode("code")

			const result = await handler.withEmptyResponseRetryNote([{ type: "text", text: "continue" }])

			expect(result).toEqual([
				{ type: "text", text: "continue" },
				{ type: "text", text: formatResponse.emptyResponseRetryNote(undefined) },
			])
		})
	})

	describe("prepareControlCharRetryContent", () => {
		it("appends one hint without stacking duplicates and pops a trailing user message", () => {
			const { handler, access } = makeHandler()
			const userContent: Anthropic.Messages.ContentBlockParam[] = [
				{ type: "text", text: "payload" },
				{ type: "text", text: CONTROL_CHAR_TOOL_ARGS_RETRY_HINT },
			]
			access.apiConversationHistory.push(
				{ role: "assistant", content: [{ type: "text", text: "assistant turn" }] },
				{ role: "user", content: userContent },
			)

			const prepared = handler.prepareControlCharRetryContent(userContent)

			expect(prepared.userMessageWasRemoved).toBe(true)
			expect(prepared.retryUserContent).toEqual([
				{ type: "text", text: "payload" },
				{ type: "text", text: CONTROL_CHAR_TOOL_ARGS_RETRY_HINT },
			])
			expect(userContent).toHaveLength(2)
			expect(access.apiConversationHistory).toHaveLength(1)
			expect(access.apiConversationHistory[0].role).toBe("assistant")
		})

		it("leaves a trailing assistant message untouched", () => {
			const { handler, access } = makeHandler()
			const userContent: Anthropic.Messages.ContentBlockParam[] = [{ type: "text", text: "payload" }]
			access.apiConversationHistory.push({
				role: "assistant",
				content: [{ type: "text", text: "assistant turn" }],
			})

			const prepared = handler.prepareControlCharRetryContent(userContent)

			expect(prepared.userMessageWasRemoved).toBe(false)
			expect(prepared.retryUserContent).toEqual([
				{ type: "text", text: "payload" },
				{ type: "text", text: CONTROL_CHAR_TOOL_ARGS_RETRY_HINT },
			])
			expect(access.apiConversationHistory).toHaveLength(1)
			expect(access.apiConversationHistory[0].role).toBe("assistant")
		})
	})

	describe("handleStreamError", () => {
		it("stops a background task cleanly on repeated control-character tool argument error", async () => {
			const { handler, access, retryHandler } = makeHandler({ isBackground: true })
			const previousError = controlCharError("Bad control character at position 10")
			const repeatedError = controlCharError("Bad control character at position 20")
			const currentItem: StackItem = {
				userContent: [{ type: "text", text: "go" }],
				includeFileDetails: false,
				retryAttempt: 1,
				previousError,
			}
			const stack: StackItem[] = []

			const result = await handler.handleStreamError(
				repeatedError,
				vi.fn(),
				currentItem,
				currentItem.userContent,
				stack,
			)

			expect(result).toBe("return_true")
			expect(stack).toEqual([])
			expect(retryHandler.backoffAndAnnounce).not.toHaveBeenCalled()
			expect(access.askSay.ask).not.toHaveBeenCalled()
			expect(access.abortReason).toBe("streaming_failed")
			expect(access.abortTask).toHaveBeenCalledTimes(1)
			expect(access.apiFailureMessage).toContain("control character")
			expect(access.apiFailureMessage).toContain(repeatedError.message)
		})

		it("asks the user on a permanent auto-retry error and builds the retry stack item", async () => {
			const { handler, access, retryHandler } = makeHandler({ autoApprovalEnabled: true })
			;(access.askSay.ask as ReturnType<typeof vi.fn>).mockResolvedValue({ response: "yesButtonClicked" })
			const authError = Object.assign(new Error("Unauthorized"), { status: 401 })
			const userContent: Anthropic.Messages.ContentBlockParam[] = [{ type: "text", text: "hello" }]
			const currentItem: StackItem = {
				userContent,
				includeFileDetails: false,
				retryAttempt: 2,
				rateLimitRetries: 1,
				previousError: new Error("previous"),
			}
			const stack: StackItem[] = []

			const result = await handler.handleStreamError(authError, vi.fn(), currentItem, userContent, stack)

			expect(result).toBe("continue")
			expect(access.askSay.ask).toHaveBeenCalledWith("api_req_failed", "Unauthorized")
			expect(access.askSay.say).toHaveBeenCalledWith("api_req_retried")
			expect(retryHandler.backoffAndAnnounce).not.toHaveBeenCalled()
			expect(stack).toEqual([
				{
					userContent,
					includeFileDetails: false,
					retryAttempt: 3,
				},
			])
			expect("rateLimitRetries" in stack[0]).toBe(false)
			expect("previousError" in stack[0]).toBe(false)
		})

		it("asks the user on repeated control-character error and builds a deduplicated retry stack item", async () => {
			const { handler, access, retryHandler } = makeHandler({ autoApprovalEnabled: true })
			;(access.askSay.ask as ReturnType<typeof vi.fn>).mockResolvedValue({ response: "yesButtonClicked" })
			const previousError = controlCharError("Bad control character at position 10")
			const repeatedError = controlCharError("Bad control character at position 20")
			const userContent: Anthropic.Messages.ContentBlockParam[] = [
				{ type: "text", text: "go" },
				{ type: "text", text: CONTROL_CHAR_TOOL_ARGS_RETRY_HINT },
			]
			access.apiConversationHistory.push({ role: "user", content: userContent })
			const currentItem: StackItem = {
				userContent,
				includeFileDetails: false,
				retryAttempt: 1,
				rateLimitRetries: 2,
				previousError,
			}
			const stack: StackItem[] = []

			const result = await handler.handleStreamError(repeatedError, vi.fn(), currentItem, userContent, stack)

			expect(result).toBe("continue")
			expect(access.askSay.ask).toHaveBeenCalledWith("api_req_failed", repeatedError.message)
			expect(access.askSay.say).toHaveBeenCalledWith("api_req_retried")
			expect(retryHandler.backoffAndAnnounce).not.toHaveBeenCalled()
			expect(stack).toEqual([
				{
					userContent: [
						{ type: "text", text: "go" },
						{ type: "text", text: CONTROL_CHAR_TOOL_ARGS_RETRY_HINT },
					],
					includeFileDetails: false,
					retryAttempt: 2,
					userMessageWasRemoved: true,
				},
			])
			expect("rateLimitRetries" in stack[0]).toBe(false)
			expect("previousError" in stack[0]).toBe(false)
			expect(access.apiConversationHistory).toEqual([])
		})
	})
})
