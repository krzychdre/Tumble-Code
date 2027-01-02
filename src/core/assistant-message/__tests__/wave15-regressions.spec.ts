import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../task/Task")
vi.mock("../../tools/validateToolUse", () => ({
	validateToolUse: vi.fn(),
	isValidToolName: vi.fn(() => true),
}))
vi.mock("../../tools/UseMcpToolTool", () => ({
	useMcpToolTool: {
		handle: vi.fn(async () => {}),
	},
}))
vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		instance: { capture: vi.fn() },
	},
}))

import { useMcpToolTool } from "../../tools/UseMcpToolTool"
import { presentAssistantMessage } from "../presentAssistantMessage"
import { createToolCallbacks } from "../toolCallbacks"
import { NativeToolCallParser } from "../NativeToolCallParser"
import { logger } from "../../../utils/logging"
import { makePresentTask } from "./presentTask"

describe("wave 1.5 assistant-message regressions", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("resets presentAssistantMessageLocked when a non-abort error throws", async () => {
		const task = makePresentTask() as any
		task.askSay.say = vi.fn(async () => {
			throw new Error("unexpected ui crash")
		})
		task.assistantMessageContent = [{ type: "text", content: "hello", partial: false }]

		await expect(presentAssistantMessage(task)).rejects.toThrow("unexpected ui crash")
		expect(task.presentAssistantMessageLocked).toBe(false)
	})

	it("does not execute useMcpToolTool when mcp_tool_use block is partial", async () => {
		const task = makePresentTask() as any
		task.assistantMessageContent = [
			{
				type: "mcp_tool_use",
				id: "mcp_1",
				name: "mcp--srv--tool",
				serverName: "srv",
				toolName: "tool",
				arguments: {},
				partial: true,
			},
		]

		await presentAssistantMessage(task)
		expect(useMcpToolTool.handle).not.toHaveBeenCalled()
	})

	it("pushes tool_result even when askSay.say('error', ...) throws in handleError", async () => {
		const task = makePresentTask() as any
		vi.spyOn(logger, "error").mockImplementation(() => {})
		task.askSay.say = vi.fn(async () => {
			throw new Error("say failed")
		})

		const { handleError } = createToolCallbacks(task, {
			block: { type: "tool_use", id: "t1", name: "read_file", params: {}, partial: false },
			toolCallId: "t1",
			toolName: "read_file",
		})

		await handleError("reading file", new Error("disk error"), "read_file")
		const pushed = task.userMessageContent.find((item: any) => item.type === "tool_result")
		expect(pushed).toBeDefined()
		expect(pushed.tool_use_id).toBe("t1")
	})

	it("rejects non-plain JSON argument payloads and truncates oversized log output", () => {
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {})

		expect(NativeToolCallParser.parseToolCall({ id: "1", name: "read_file", arguments: "[]" })).toBeNull()
		expect(NativeToolCallParser.parseToolCall({ id: "2", name: "read_file", arguments: "null" })).toBeNull()
		expect(NativeToolCallParser.parseToolCall({ id: "3", name: "read_file", arguments: '"str"' })).toBeNull()

		expect(NativeToolCallParser.parseDynamicMcpTool({ id: "4", name: "mcp--s--t", arguments: "[1,2]" })).toBeNull()
		expect(NativeToolCallParser.parseDynamicMcpTool({ id: "5", name: "mcp--s--t", arguments: "null" })).toBeNull()

		const huge = JSON.stringify({ path: "a".repeat(2000) })
		expect(NativeToolCallParser.parseToolCall({ id: "6", name: "read_file", arguments: huge + "{" })).toBeNull()
		const logged = errorSpy.mock.calls.flat().join("\n")
		expect(logged).toContain("[truncated")
	})

	it("bounds deltaBuffer growth when tool name never arrives", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
		const parser = new NativeToolCallParser()
		const chunk = "x".repeat(600_000)

		parser.processRawChunk({ index: 0, id: "call_1", arguments: chunk })
		parser.processRawChunk({ index: 0, arguments: chunk })
		// A small chunk after overflow must not be spliced onto the truncated buffer.
		parser.processRawChunk({ index: 0, arguments: "tail" })
		const events = parser.processRawChunk({ index: 0, name: "read_file" })

		const deltas = events.filter((e) => e.type === "tool_call_delta")
		expect(deltas).toHaveLength(1)
		expect(deltas[0].delta).toBe(chunk)
		expect(warnSpy).toHaveBeenCalledTimes(1)
	})
})
