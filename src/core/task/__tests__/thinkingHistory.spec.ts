// cd src && npx vitest run core/task/__tests__/thinkingHistory.spec.ts
//
// Claude's signed thinking blocks and xAI's reasoning items through the real TaskMessageLog
// (storage) and the real ApiRequestBuilder (what a request sends), with the catalog's model info
// choosing the strategy.

import type { Anthropic } from "@anthropic-ai/sdk"
import type OpenAI from "openai"

import { type ModelInfo, type ProviderSettings, anthropicModels, geminiModels, xaiModels } from "@tumble-code/types"

import type { ReasoningItemBlock } from "../../../api/transform/stream"

import type { ApiMessage } from "../../task-persistence"
import { ApiRequestBuilder, type ApiRequestBuilderAccess } from "../ApiRequestBuilder"
import { TaskMessageLog, type TaskMessageLogAccess } from "../TaskMessageLog"
import { type CapturedThinkingBlock, type RequestPrefix, placeThinkingBlocks } from "../thinkingHistory"

vi.mock("../../task-persistence", () => ({
	saveApiMessages: vi.fn().mockResolvedValue(undefined),
	readApiMessages: vi.fn().mockResolvedValue([]),
	saveTaskMessages: vi.fn().mockResolvedValue(undefined),
	readTaskMessages: vi.fn().mockResolvedValue([]),
	taskMetadata: vi.fn(),
}))

const SIGNED = anthropicModels["claude-opus-4-8"]
const PRESERVED = anthropicModels["claude-opus-5-5"]
const NOT_CLAUDE: ModelInfo = geminiModels["gemini-2.5-flash"]
const THINKING_ON: ProviderSettings = { enableReasoningEffort: true }

const readTool: OpenAI.Chat.ChatCompletionTool = {
	type: "function",
	function: { name: "read_file", parameters: { type: "object" } },
}
const writeTool: OpenAI.Chat.ChatCompletionTool = {
	type: "function",
	function: { name: "write_to_file", parameters: { type: "object" } },
}
const PREFIX: RequestPrefix = { systemPrompt: "You are Tumble.", tools: [readTool, writeTool] }

const thinking = (text: string): Anthropic.Messages.ThinkingBlockParam => ({
	type: "thinking",
	thinking: text,
	signature: `sig-${text}`,
})
const toolUse = (id: string): Anthropic.Messages.ToolUseBlockParam => ({
	type: "tool_use",
	id,
	name: "read_file",
	input: { path: `${id}.ts` },
})

/** A task whose history TaskMessageLog writes and ApiRequestBuilder reads, on a switchable model. */
function makeTask(info: ModelInfo, modelId = "model") {
	const access = {
		taskId: "task-1",
		globalStoragePath: "/tmp/storage",
		apiConversationHistory: [] as ApiMessage[],
		microcompactedIds: new Set<string>(),
		api: { getModel: () => ({ id: access.modelId, info: access.info }) },
		info,
		modelId,
		apiConfiguration: THINKING_ON,
	}
	const log = new TaskMessageLog(access as unknown as TaskMessageLogAccess)
	const builder = new ApiRequestBuilder(access as unknown as ApiRequestBuilderAccess)

	/**
	 * One request and its answer, the way TaskApiLoop and TaskStreamProcessor run it: the
	 * answer keeps its thinking blocks only when the request returned a fingerprint. Returns
	 * the messages the request sent.
	 */
	async function turn(
		answer: { blocks: CapturedThinkingBlock[]; content: Anthropic.Messages.ContentBlockParam[] },
		prefix: RequestPrefix = PREFIX,
	) {
		const { messages, thinkingPrefix } = builder.buildRequestMessages(prefix)
		await log.addToApiConversationHistory(
			{ role: "assistant", content: answer.content },
			"the reasoning as text",
			thinkingPrefix === undefined ? undefined : { blocks: answer.blocks, prefix: thinkingPrefix },
		)
		const toolUses = answer.content.filter((block) => block.type === "tool_use")
		await log.addToApiConversationHistory({
			role: "user",
			content: toolUses.map((block) => ({
				type: "tool_result",
				tool_use_id: block.id,
				content: "x".repeat(500),
			})),
		})
		return messages
	}

	/** The messages the next request sends. */
	const nextRequest = (prefix: RequestPrefix = PREFIX) => builder.buildRequestMessages(prefix).messages

	return { access, log, turn, nextRequest }
}

/** The thinking blocks of each assistant message a request sent, in order. */
function sentThinking(messages: unknown[]): string[][] {
	return (messages as Anthropic.Messages.MessageParam[])
		.filter((message) => message.role === "assistant")
		.map((message) =>
			(message.content as Anthropic.Messages.ContentBlockParam[]).flatMap((block) =>
				block.type === "thinking" ? [block.thinking] : block.type === "redacted_thinking" ? ["redacted"] : [],
			),
		)
}

async function startTask(info: ModelInfo, modelId?: string) {
	const task = makeTask(info, modelId)
	await task.log.addToApiConversationHistory({ role: "user", content: "Fix the bug" })
	return task
}

const oneToolTurn = (id: string) => ({ blocks: [{ block: thinking(id), beforeToolUseId: id }], content: [toolUse(id)] })

describe("Claude thinking blocks in the history", () => {
	it("stores a response's blocks in response order and sends them back to a model with signed thinking", async () => {
		const task = await startTask(SIGNED)

		await task.turn({
			blocks: [
				{ block: thinking("before the text") },
				{ block: { type: "redacted_thinking", data: "opaque" } },
				{ block: thinking("before t1"), beforeToolUseId: "t1" },
			],
			content: [{ type: "text", text: "Reading it." }, toolUse("t1")],
		})

		const stored = task.access.apiConversationHistory[1]
		expect(stored.content).toEqual([
			thinking("before the text"),
			{ type: "redacted_thinking", data: "opaque" },
			{ type: "text", text: "Reading it." },
			thinking("before t1"),
			toolUse("t1"),
		])
		expect(stored.thinkingPrefix).toMatch(/^[0-9a-f]{64}$/)

		const sent = task.nextRequest()
		expect(sent[1]).toEqual({ role: "assistant", content: stored.content })
		expect(JSON.stringify(sent)).not.toContain("thinkingPrefix")
	})

	it("leaves out the blocks at and after a microcompacted tool result, keeping the ones before it", async () => {
		const task = await startTask(SIGNED)
		await task.turn(oneToolTurn("t1"))
		await task.turn(oneToolTurn("t2"))
		await task.turn(oneToolTurn("t3"))
		expect(sentThinking(task.nextRequest())).toEqual([["t1"], ["t2"], ["t3"]])

		// t1's result sits between the first and the second answer.
		task.access.microcompactedIds.add("t1")

		expect(sentThinking(task.nextRequest())).toEqual([["t1"], [], []])
		// Only the request copy changes.
		expect(sentThinking(task.access.apiConversationHistory)).toEqual([["t1"], ["t2"], ["t3"]])
	})

	it.each<[string, RequestPrefix, string[][]]>([
		["another system prompt", { ...PREFIX, systemPrompt: "You are Tumble in Ask mode." }, [[], []]],
		["another tool set", { ...PREFIX, tools: [readTool] }, [[], []]],
		["the same tools in another order", { ...PREFIX, tools: [writeTool, readTool] }, [["t1"], ["t2"]]],
	])("with %s, sends %j", async (_label, prefix, expected) => {
		const task = await startTask(SIGNED)
		await task.turn(oneToolTurn("t1"))
		await task.turn(oneToolTurn("t2"))

		expect(sentThinking(task.nextRequest(prefix))).toEqual(expected)
	})

	it("sends no block while a request does not think, and all of them again once it does", async () => {
		const task = await startTask(SIGNED)
		await task.turn(oneToolTurn("t1"))

		task.access.apiConfiguration = { enableReasoningEffort: false }
		expect(sentThinking(await task.turn(oneToolTurn("t2")))).toEqual([[]])
		expect(sentThinking(task.access.apiConversationHistory)).toEqual([["t1"], []])

		task.access.apiConfiguration = THINKING_ON
		expect(sentThinking(task.nextRequest())).toEqual([["t1"], []])
	})

	// Whether a request thinks comes from the request's own thinking value (getClaudeThinking).
	it.each<[string, ModelInfo, ProviderSettings, boolean]>([
		["Sonnet 5, toggle unset (adaptive by default)", anthropicModels["claude-sonnet-5"], {}, true],
		[
			"Sonnet 5, toggle off (disabled)",
			anthropicModels["claude-sonnet-5"],
			{ enableReasoningEffort: false },
			false,
		],
		["Opus 4.8, toggle unset (off by default)", SIGNED, {}, false],
		["Opus 4.5, budget on", anthropicModels["claude-opus-4-5-20251101"], THINKING_ON, true],
		[
			"Opus 4.5, budget on but no budget below max_tokens",
			anthropicModels["claude-opus-4-5-20251101"],
			{ ...THINKING_ON, modelMaxTokens: 1024 },
			false,
		],
	])("on %s, sends the stored blocks: %s", async (_label, info, settings, sends) => {
		const task = await startTask(info)
		await task.turn(oneToolTurn("t1"))
		task.access.apiConfiguration = settings

		expect(sentThinking(task.nextRequest())).toEqual([sends ? ["t1"] : []])
	})

	it("stores the blocks of a model with preserved thinking but sends none of them", async () => {
		const task = await startTask(PRESERVED)
		await task.turn(oneToolTurn("t1"))

		expect(sentThinking(task.access.apiConversationHistory)).toEqual([["t1"]])
		expect(sentThinking(task.nextRequest())).toEqual([[]])
	})

	it("after a switch from preserved to signed thinking, sends both models' blocks", async () => {
		const task = await startTask(PRESERVED)
		await task.turn(oneToolTurn("t1"))
		task.access.info = SIGNED
		await task.turn(oneToolTurn("t2"))

		// The API drops the blocks the model cannot read; ours must not cut the later ones off.
		expect(sentThinking(task.nextRequest())).toEqual([["t1"], ["t2"]])
	})

	it("sends no Claude block to another model and stores its reasoning as plain text", async () => {
		const task = await startTask(SIGNED)
		await task.turn(oneToolTurn("t1"))
		task.access.info = NOT_CLAUDE
		await task.turn(oneToolTurn("t2"))

		expect(sentThinking(task.nextRequest())).toEqual([[], []])
		expect(task.access.apiConversationHistory[3].content).toEqual([
			{ type: "reasoning", text: "the reasoning as text", summary: [] },
			toolUse("t2"),
		])
	})
})

const GROK = xaiModels["grok-4.7"]

const reasoningItem = (id: string): ReasoningItemBlock => ({
	type: "reasoning_item",
	item: { type: "reasoning", id: `rs_${id}`, summary: [], encrypted_content: `enc-${id}`, status: "completed" },
})

const xaiToolTurn = (id: string) => ({
	blocks: [{ block: reasoningItem(id), beforeToolUseId: id }],
	content: [toolUse(id)],
})

/** The encrypted_content of the reasoning items of each assistant message a request sent. */
function sentItems(messages: unknown[]): unknown[][] {
	return (messages as { role: string; content: { type: string; item?: { encrypted_content: unknown } }[] }[])
		.filter((message) => message.role === "assistant")
		.map((message) => message.content.flatMap((block) => (block.item ? [block.item.encrypted_content] : [])))
}

describe("xAI reasoning items in the history", () => {
	it("stores them in place, bound to the model, and sends them all back to it after history edits", async () => {
		const task = await startTask(GROK, "grok-4.7")
		await task.turn(xaiToolTurn("t1"))
		await task.turn(xaiToolTurn("t2"))

		const stored = task.access.apiConversationHistory[1]
		expect(stored.content).toEqual([reasoningItem("t1"), toolUse("t1")])
		expect(stored.thinkingPrefix).toBe("grok-4.7")

		// xAI checks no prefix: a microcompacted result and a new system prompt keep every item.
		task.access.microcompactedIds.add("t1")
		const sent = task.nextRequest({ ...PREFIX, systemPrompt: "You are Tumble in Ask mode." })
		expect(sent[1]).toEqual({ role: "assistant", content: stored.content })
		expect(sentItems(sent)).toEqual([["enc-t1"], ["enc-t2"]])
		expect(JSON.stringify(sent)).not.toContain("thinkingPrefix")
	})

	it.each<[string, ModelInfo, string]>([
		["another xAI model", xaiModels["grok-4.3"], "grok-4.3"],
		["a Claude model", SIGNED, "claude-opus-4-8"],
		["a model that keeps no blocks", NOT_CLAUDE, "gemini-2.5-flash"],
	])("sends none to %s, and all again after the switch back", async (_label, info, modelId) => {
		const task = await startTask(GROK, "grok-4.7")
		await task.turn(xaiToolTurn("t1"))

		task.access.info = info
		task.access.modelId = modelId
		expect(sentItems(task.nextRequest())).toEqual([[]])

		task.access.info = GROK
		task.access.modelId = "grok-4.7"
		expect(sentItems(task.nextRequest())).toEqual([["enc-t1"]])
	})

	it("an xAI turn between two Claude turns cuts off none of Claude's blocks", async () => {
		const task = await startTask(SIGNED, "claude-opus-4-8")
		await task.turn(oneToolTurn("t1"))
		task.access.info = GROK
		task.access.modelId = "grok-4.7"
		await task.turn(xaiToolTurn("t2"))
		task.access.info = SIGNED
		task.access.modelId = "claude-opus-4-8"
		await task.turn(oneToolTurn("t3"))

		const sent = task.nextRequest()
		expect(sentThinking(sent)).toEqual([["t1"], [], ["t3"]])
		expect(sentItems(sent)).toEqual([[], [], []])
	})

	it("keeps no item for a non-reasoning id and stores its reasoning as plain text", async () => {
		const task = await startTask(xaiModels["grok-4.20-0309-non-reasoning"], "grok-4.20-0309-non-reasoning")
		await task.turn(xaiToolTurn("t1"))

		expect(task.access.apiConversationHistory[1].content).toEqual([
			{ type: "reasoning", text: "the reasoning as text", summary: [] },
			toolUse("t1"),
		])
	})
})

describe("placeThinkingBlocks", () => {
	it("puts a block whose tool call the message no longer has at the end", () => {
		expect(
			placeThinkingBlocks(
				[toolUse("new_task")],
				[
					{ block: thinking("for new_task"), beforeToolUseId: "new_task" },
					{ block: thinking("for a dropped call"), beforeToolUseId: "dropped" },
				],
			),
		).toEqual([thinking("for new_task"), toolUse("new_task"), thinking("for a dropped call")])
	})
})
