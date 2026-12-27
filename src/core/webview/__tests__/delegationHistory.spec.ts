import type { ClineMessage } from "@tumble-code/types"

import type { ApiMessage } from "../../task-persistence"
import {
	findLastNewTaskToolUse,
	formatSubtaskResult,
	hasToolResultFor,
	injectSubtaskResultIntoParentHistories,
} from "../delegationHistory"

const newTask = (id?: string) => ({ type: "tool_use" as const, name: "new_task", id, input: {} })
const otherTool = (id: string) => ({ type: "tool_use" as const, name: "read_file", id, input: {} })
const result = (toolUseId: string) => ({ type: "tool_result" as const, tool_use_id: toolUseId, content: "ok" })
const text = (t: string) => ({ type: "text" as const, text: t })

describe("findLastNewTaskToolUse", () => {
	it.each([
		{ name: "empty history", messages: [], expected: undefined },
		{
			name: "no assistant message",
			messages: [{ role: "user", content: [text("hi")] }],
			expected: undefined,
		},
		{
			name: "one delegation",
			messages: [
				{ role: "user", content: [text("do it")] },
				{ role: "assistant", content: [text("delegating"), newTask("tu-1")] },
			],
			expected: { toolUseId: "tu-1", messageIndex: 1 },
		},
		{
			name: "two delegations: the later one wins",
			messages: [
				{ role: "assistant", content: [newTask("tu-1")] },
				{ role: "user", content: [result("tu-1")] },
				{ role: "assistant", content: [newTask("tu-2")] },
				{ role: "user", content: [text("more")] },
			],
			expected: { toolUseId: "tu-2", messageIndex: 2 },
		},
		{
			name: "new_task after another tool in the same message",
			messages: [{ role: "assistant", content: [otherTool("tu-r"), newTask("tu-n")] }],
			expected: { toolUseId: "tu-n", messageIndex: 0 },
		},
		{
			name: "a new_task block inside a user message is ignored",
			messages: [{ role: "user", content: [newTask("tu-x")] }],
			expected: undefined,
		},
		{
			name: "string content is ignored",
			messages: [{ role: "assistant", content: "new_task" }],
			expected: undefined,
		},
		{
			name: "only the first new_task block of a message counts; without an id the scan moves to earlier messages",
			messages: [
				{ role: "assistant", content: [newTask("tu-old")] },
				{ role: "assistant", content: [newTask(undefined), newTask("tu-ignored")] },
			],
			expected: { toolUseId: "tu-old", messageIndex: 0 },
		},
	])("$name", ({ messages, expected }) => {
		expect(findLastNewTaskToolUse(messages)).toEqual(expected)
	})
})

describe("hasToolResultFor", () => {
	const history = [
		{ role: "assistant", content: [newTask("tu-1")] },
		{ role: "user", content: [text("unrelated")] },
		{ role: "user", content: [result("tu-1")] },
		{ role: "assistant", content: [result("tu-2")] },
		{ role: "user", content: "tu-3" },
	]

	it.each([
		{ name: "matching result after the start index", toolUseId: "tu-1", fromIndex: 0, expected: true },
		{ name: "start index exactly on the result", toolUseId: "tu-1", fromIndex: 2, expected: true },
		{ name: "result before the start index", toolUseId: "tu-1", fromIndex: 3, expected: false },
		{ name: "different tool_use_id", toolUseId: "tu-9", fromIndex: 0, expected: false },
		{ name: "tool_result inside an assistant message", toolUseId: "tu-2", fromIndex: 0, expected: false },
		{ name: "string content", toolUseId: "tu-3", fromIndex: 0, expected: false },
	])("$name", ({ toolUseId, fromIndex, expected }) => {
		expect(hasToolResultFor(history, toolUseId, fromIndex)).toBe(expected)
	})

	it("scans from the start when no index is given", () => {
		expect(hasToolResultFor(history, "tu-1")).toBe(true)
	})
})

describe("formatSubtaskResult", () => {
	it.each([
		{ notes: "", expected: "Subtask c1 completed.\n\nResult:\nAll done" },
		{ notes: "The user wrote...", expected: "Subtask c1 completed.\n\nResult:\nAll done\n\nThe user wrote..." },
	])("formats a result with notes $notes", ({ notes, expected }) => {
		expect(formatSubtaskResult("c1", "All done", notes)).toBe(expected)
	})
})

describe("injectSubtaskResultIntoParentHistories", () => {
	const newTaskUse = (id: string) => ({ type: "tool_use" as const, name: "new_task", id, input: {} })

	it("appends subtask_result UI message and tool_result API message without mutating inputs", () => {
		const clineInput: ClineMessage[] = [{ type: "say", say: "text", text: "starting", ts: 1 }]
		const apiInput: ApiMessage[] = [
			{ role: "user", content: [text("go")], ts: 1 },
			{ role: "assistant", content: [newTaskUse("tu-1")], ts: 2 },
		]
		const clineSnapshot = structuredClone(clineInput)
		const apiSnapshot = structuredClone(apiInput)

		const output = injectSubtaskResultIntoParentHistories({
			parentClineMessages: clineInput,
			parentApiMessages: apiInput,
			childTaskId: "child-1",
			completionResultSummary: "All done",
			notes: "Extra note",
			ts: 99,
		})

		expect(clineInput).toEqual(clineSnapshot)
		expect(apiInput).toEqual(apiSnapshot)
		expect(output.parentClineMessages.at(-1)).toEqual({
			type: "say",
			say: "subtask_result",
			text: "All done",
			ts: 99,
		})
		expect(output.parentApiMessages.at(-1)).toEqual({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "tu-1",
					content: "Subtask child-1 completed.\n\nResult:\nAll done\n\nExtra note",
				},
			],
			ts: 99,
		})
	})

	it("updates existing tool_result idempotently and skips duplicate subtask_result UI message", () => {
		const output1 = injectSubtaskResultIntoParentHistories({
			parentClineMessages: [],
			parentApiMessages: [{ role: "assistant", content: [newTaskUse("tu-1")], ts: 1 }],
			childTaskId: "child-1",
			completionResultSummary: "Done",
			notes: "",
			ts: 10,
		})
		const output2 = injectSubtaskResultIntoParentHistories({
			parentClineMessages: output1.parentClineMessages,
			parentApiMessages: output1.parentApiMessages,
			childTaskId: "child-1",
			completionResultSummary: "Done",
			notes: "Added note",
			ts: 20,
		})

		expect(output2.parentClineMessages).toHaveLength(1)
		expect(output2.parentApiMessages).toHaveLength(2)
		expect(output2.parentApiMessages[1]).toMatchObject({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "tu-1",
					content: "Subtask child-1 completed.\n\nResult:\nDone\n\nAdded note",
				},
			],
		})
		// First output remains unmutated
		expect(output1.parentApiMessages[1]).toMatchObject({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "tu-1",
					content: "Subtask child-1 completed.\n\nResult:\nDone",
				},
			],
		})
	})

	it("falls back to a plain user text note idempotently when no new_task tool_use exists", () => {
		const first = injectSubtaskResultIntoParentHistories({
			parentClineMessages: [],
			parentApiMessages: [{ role: "user", content: [text("hello")], ts: 1 }],
			childTaskId: "child-2",
			completionResultSummary: "Finished",
			notes: "",
			ts: 50,
		})
		const second = injectSubtaskResultIntoParentHistories({
			parentClineMessages: first.parentClineMessages,
			parentApiMessages: first.parentApiMessages,
			childTaskId: "child-2",
			completionResultSummary: "Finished",
			notes: "",
			ts: 60,
		})

		expect(first.parentApiMessages).toHaveLength(2)
		expect(first.parentApiMessages[1]).toEqual({
			role: "user",
			content: [{ type: "text", text: "Subtask child-2 completed.\n\nResult:\nFinished" }],
			ts: 50,
		})
		expect(second.parentApiMessages).toHaveLength(2)
		expect(second.parentClineMessages).toHaveLength(1)
	})

	it("reconciles injected tool_result IDs via validateAndFixToolResultIds against the preceding assistant message", () => {
		const output = injectSubtaskResultIntoParentHistories({
			parentClineMessages: [],
			parentApiMessages: [
				{ role: "assistant", content: [newTaskUse("tu-old")], ts: 1 },
				{ role: "user", content: [text("intervening")], ts: 2 },
				{ role: "assistant", content: [otherTool("tu-other")], ts: 3 },
			],
			childTaskId: "child-3",
			completionResultSummary: "Done",
			notes: "",
			ts: 70,
		})

		expect(output.parentApiMessages.at(-1)).toEqual({
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "tu-other",
					content: "Subtask child-3 completed.\n\nResult:\nDone",
				},
			],
			ts: 70,
		})
	})
})
