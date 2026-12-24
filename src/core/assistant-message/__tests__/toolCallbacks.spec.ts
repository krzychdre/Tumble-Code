// npx vitest run src/core/assistant-message/__tests__/toolCallbacks.spec.ts

import { describe, it, expect, beforeEach, vi } from "vitest"

import { formatResponse } from "../../prompts/responses"
import { BaseTool } from "../../tools/BaseTool"
import { ToolRepetitionDetector } from "../../tools/ToolRepetitionDetector"
import { createToolCallbacks } from "../toolCallbacks"
import { logger } from "../../../utils/logging"
import type { McpToolUse, ToolUse } from "../../../shared/tools"

vi.mock("../../task/Task")

const toolUseBlock = (path = "a.ts") =>
	({ type: "tool_use", name: "read_file", params: { path }, partial: false }) as ToolUse

const mcpToolUseBlock = (args: Record<string, unknown> = {}) =>
	({
		type: "mcp_tool_use",
		name: "mcp_server_tool",
		serverName: "server",
		toolName: "tool",
		arguments: args,
		partial: false,
	}) as McpToolUse

/**
 * Unit tests for the one factory that builds the callbacks `presentAssistantMessage` hands
 * to a tool. The end-to-end behavior for both block kinds is pinned in
 * `presentAssistantMessage-tool-callbacks.spec.ts`; these cover what only the factory sees.
 */
describe("createToolCallbacks", () => {
	let task: any

	beforeEach(() => {
		task = {
			abort: false,
			abandoned: false,
			consecutiveMistakeCount: 0,
			didRejectTool: false,
			userMessageContent: [],
			recordToolError: vi.fn(),
			pushToolResultToUserContent: vi.fn(),
			toolRepetitionDetector: new ToolRepetitionDetector(3),
			askSay: {
				ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
				say: vi.fn().mockResolvedValue(undefined),
			},
		}
	})

	it("records the result under the tool name it was given", () => {
		const callbacks = createToolCallbacks(task, {
			block: toolUseBlock(),
			toolCallId: "call_1",
			toolName: "read_file",
		})

		callbacks.pushToolResult("contents")

		expect(task.pushToolResultToUserContent).toHaveBeenCalledWith(
			{ type: "tool_result", tool_use_id: "call_1", content: "contents" },
			{ toolName: "read_file" },
		)
	})

	it("reports through hasToolResult whether the block already delivered its result", () => {
		const callbacks = createToolCallbacks(task, {
			block: toolUseBlock(),
			toolCallId: "call_1",
			toolName: "read_file",
		})

		expect(callbacks.hasToolResult()).toBe(false)
		callbacks.pushToolResult("contents")
		expect(callbacks.hasToolResult()).toBe(true)
	})

	it("pushes nothing when there is no tool call id, but still closes the block", () => {
		const callbacks = createToolCallbacks(task, {
			block: mcpToolUseBlock(),
			toolCallId: undefined,
			toolName: "use_mcp_tool",
		})

		callbacks.pushToolResult("orphan")

		expect(task.pushToolResultToUserContent).not.toHaveBeenCalled()
		expect(task.userMessageContent).toEqual([])
		expect(callbacks.hasToolResult()).toBe(true)
	})

	it("asks for the finish-subtask approval as a finishTask tool ask", async () => {
		const callbacks = createToolCallbacks(task, {
			block: toolUseBlock(),
			toolCallId: "call_1",
			toolName: "attempt_completion",
		})

		await expect(callbacks.askFinishSubTaskApproval()).resolves.toBe(true)
		expect(task.askSay.ask).toHaveBeenCalledWith(
			"tool",
			JSON.stringify({ tool: "finishTask" }),
			false,
			undefined,
			false,
		)
	})

	it("keeps the callbacks of two blocks independent", () => {
		const first = createToolCallbacks(task, { block: toolUseBlock(), toolCallId: "a", toolName: "x" })
		const second = createToolCallbacks(task, { block: toolUseBlock(), toolCallId: "b", toolName: "y" })

		first.pushToolResult("one")
		second.pushToolResult(formatResponse.toolDenied())

		expect(task.pushToolResultToUserContent).toHaveBeenCalledTimes(2)
		expect(first.hasToolResult()).toBe(true)
		expect(second.hasToolResult()).toBe(true)
	})

	it("reports the result of a tool_use block to the repetition detector", () => {
		const block = toolUseBlock()

		// The same call four times, every result new: without the report the fourth is stopped.
		const allowed: boolean[] = []
		for (let i = 0; i < 4; i++) {
			allowed.push(task.toolRepetitionDetector.check(block).allowExecution)
			createToolCallbacks(task, { block, toolCallId: `call_${i}`, toolName: "read_file" }).pushToolResult(
				`out ${i}`,
			)
		}

		expect(allowed).toEqual([true, true, true, true])
	})

	it("reports the result of an mcp_tool_use block to the repetition detector", () => {
		const detector = task.toolRepetitionDetector as ToolRepetitionDetector
		const blocks = [mcpToolUseBlock({ page: 1 }), mcpToolUseBlock({ page: 2 })]

		// The same two calls in four turns, every result new.
		const allowed: boolean[] = []
		for (let turn = 0; turn < 4; turn++) {
			detector.startTurn()
			for (const block of blocks) {
				allowed.push(detector.check(block).allowExecution)
				createToolCallbacks(task, { block, toolCallId: "call", toolName: "use_mcp_tool" }).pushToolResult(
					`out ${turn}`,
				)
			}
		}

		expect(allowed).not.toContain(false)
	})

	describe("the error a tool reports reaches the model without its stack trace", () => {
		/**
		 * A real `BaseTool` whose `execute` throws: the safety net in `BaseTool.handle`
		 * routes the throw to `handleError`, which is the path every tool failure ends on.
		 */
		class ThrowingTool extends BaseTool<"read_file"> {
			readonly name = "read_file" as const
			constructor(private readonly error: unknown) {
				super()
			}
			async execute(): Promise<void> {
				throw this.error
			}
		}

		function toolResultText(): string {
			const [[toolResult]] = task.pushToolResultToUserContent.mock.calls
			return String(toolResult.content)
		}

		beforeEach(() => {
			vi.spyOn(logger, "error").mockImplementation(() => {})
		})

		it("sends only the message of an Error thrown inside a tool", async () => {
			const error = new Error("ENOENT: no such file or directory, open 'missing.ts'")
			error.stack = `Error: ${error.message}\n    at ThrowingTool.execute (/home/someone/project/src/core/tools/ReadFileTool.ts:42:13)`
			const callbacks = createToolCallbacks(task, {
				block: toolUseBlock(),
				toolCallId: "call_1",
				toolName: "read_file",
			})

			await new ThrowingTool(error).handle(
				task,
				{ type: "tool_use", name: "read_file", params: {}, nativeArgs: {}, partial: false } as any,
				callbacks,
			)

			const text = toolResultText()
			const parsed = JSON.parse(text)
			expect(parsed.error).toBe("Error executing read_file: ENOENT: no such file or directory, open 'missing.ts'")
			expect(text).not.toContain("stack")
			expect(text).not.toContain("ReadFileTool.ts:42")
			expect(text).not.toContain("/home/someone")
			// The teaching fields from formatResponse.toolError are still there.
			expect(parsed.status).toBe("error")
			expect(parsed.failed_tool).toBe("read_file")
			expect(parsed.minimal_valid_example).toBeDefined()
		})

		it("keeps the stack in the log and the plain message in the UI", async () => {
			const error = new Error("boom")
			error.stack = "Error: boom\n    at somewhere (/home/someone/project/file.ts:1:1)"
			const callbacks = createToolCallbacks(task, {
				block: toolUseBlock(),
				toolCallId: "call_1",
				toolName: "read_file",
			})

			await callbacks.handleError("reading file", error, "read_file")

			expect(task.askSay.say).toHaveBeenCalledWith("error", "Error reading file:\nboom")
			const logged = vi
				.mocked(logger.error)
				.mock.calls.flat()
				.map((arg) => (arg instanceof Error ? String(arg.stack) : String(arg)))
				.join("\n")
			expect(logged).toContain("at somewhere (/home/someone/project/file.ts:1:1)")
		})

		it("keeps the message of the cause, without the cause's stack", async () => {
			const cause = new Error("connect ECONNREFUSED 127.0.0.1:443")
			cause.stack = "Error: connect ECONNREFUSED\n    at TCPConnectWrap.afterConnect (node:net:1:1)"
			const error = new Error("fetch failed", { cause })
			const callbacks = createToolCallbacks(task, {
				block: toolUseBlock(),
				toolCallId: "call_1",
				toolName: "read_file",
			})

			await callbacks.handleError("fetching", error, "read_file")

			const text = toolResultText()
			expect(JSON.parse(text).error).toBe(
				"Error fetching: fetch failed (cause: connect ECONNREFUSED 127.0.0.1:443)",
			)
			expect(text).not.toContain("afterConnect")
		})

		it("describes a thrown value without a message, still without a stack", async () => {
			const callbacks = createToolCallbacks(task, {
				block: toolUseBlock(),
				toolCallId: "call_1",
				toolName: "read_file",
			})
			const notAnError = { code: "E_WEIRD", stack: "at nowhere (/secret/path.ts:1:1)" }

			await callbacks.handleError("doing things", notAnError as unknown as Error, "read_file")

			const text = toolResultText()
			expect(JSON.parse(text).error).toBe('Error doing things: {"code":"E_WEIRD"}')
			expect(text).not.toContain("/secret/path.ts")
		})

		it("describes a thrown string as its JSON string, to the model and in the UI", async () => {
			const callbacks = createToolCallbacks(task, {
				block: toolUseBlock(),
				toolCallId: "call_1",
				toolName: "read_file",
			})

			await callbacks.handleError("doing things", "disk on fire" as unknown as Error, "read_file")

			expect(JSON.parse(toolResultText()).error).toBe('Error doing things: "disk on fire"')
			expect(task.askSay.say).toHaveBeenCalledWith("error", 'Error doing things:\n"disk on fire"')
		})
	})
})
