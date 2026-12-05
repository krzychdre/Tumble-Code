// cd src && npx vitest run core/task/__tests__/TaskStreamProcessor.thinking-blocks.spec.ts
//
// The stream processor keeps a response's thinking_block chunks with the place each came in
// (before the text, or before a tool call) and hands them to the history with the request's
// fingerprint, only when the API loop set one for the request.

import { TaskStreamProcessor, type TaskStreamProcessorAccess } from "../TaskStreamProcessor"
import type { ApiStreamChunk } from "../../../api/transform/stream"

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: { instance: { capture: vi.fn() } },
}))

vi.mock("../../assistant-message", () => ({
	presentAssistantMessage: vi.fn(),
}))

const MODEL_INFO = { maxTokens: 8192, contextWindow: 200_000, supportsPromptCache: true } as any

function makeAccess(requestThinkingPrefix: string | undefined) {
	return {
		taskId: "task-1",
		instanceId: "inst-1",
		abort: false,
		abandoned: false,
		apiConfiguration: { apiProvider: "anthropic" },
		assistantMessageContent: [],
		userMessageContent: [],
		streamingToolCallIndices: new Map<string, number>(),
		clineMessages: [],
		consecutiveNoAssistantMessagesCount: 0,
		requestThinkingPrefix,
		askSay: { say: vi.fn() },
		history: { addToApiConversationHistory: vi.fn().mockResolvedValue(undefined) },
		pushToolResultToUserContent: vi.fn().mockReturnValue(true),
	} as unknown as TaskStreamProcessorAccess & { history: { addToApiConversationHistory: ReturnType<typeof vi.fn> } }
}

const before = { type: "thinking", thinking: "first", signature: "s1" } as const
const progress = { type: "thinking", thinking: "reading next", signature: "s2" } as const

const CHUNKS: ApiStreamChunk[] = [
	{ type: "thinking_block", block: before },
	{ type: "text", text: "Reading it." },
	{ type: "thinking_block", block: progress },
	{ type: "tool_call_partial", index: 2, id: "toolu.1", name: "read_file", arguments: '{"path":"a.ts"}' },
	{ type: "finish_reason", finishReason: "tool_calls" },
]

async function saveAnswer(requestThinkingPrefix: string | undefined, chunks = CHUNKS) {
	const access = makeAccess(requestThinkingPrefix)
	const processor = new TaskStreamProcessor(access, {} as any)
	for (const chunk of chunks) {
		processor.processChunk(chunk, MODEL_INFO)
	}
	await processor.assembleAndSaveAssistantMessage()
	return access.history.addToApiConversationHistory.mock.calls[0]
}

describe("TaskStreamProcessor thinking blocks", () => {
	it("hands the blocks over with their places and the request's fingerprint", async () => {
		const [message, , thinking] = await saveAnswer("fingerprint")

		expect(thinking).toEqual({
			blocks: [
				{ block: before, beforeToolUseId: undefined },
				// The id as the assembler stores the tool_use (sanitized).
				{ block: progress, beforeToolUseId: "toolu_1" },
			],
			prefix: "fingerprint",
		})
		expect(message.content.map((block: { type: string }) => block.type)).toEqual(["text", "tool_use"])
	})

	it("places a block sent after the stream before the call it names, one without a call before the text", async () => {
		const first = { type: "reasoning_item", item: { type: "reasoning", encrypted_content: "e1" } } as const
		const second = { type: "reasoning_item", item: { type: "reasoning", encrypted_content: "e2" } } as const

		const [, , thinking] = await saveAnswer("grok-4.7", [
			{ type: "text", text: "Reading it." },
			{ type: "tool_call_partial", index: 0, id: "call.1", name: "read_file", arguments: '{"path":"a.ts"}' },
			{ type: "finish_reason", finishReason: "tool_calls" },
			{ type: "thinking_block", block: first },
			{ type: "thinking_block", block: second, beforeToolUseId: "call.1" },
		])

		expect(thinking.blocks).toEqual([
			{ block: second, beforeToolUseId: "call_1" },
			{ block: first, beforeToolUseId: undefined },
		])
	})

	it("keeps no block when the request's model does not keep them", async () => {
		const [, , thinking] = await saveAnswer(undefined)

		expect(thinking).toBeUndefined()
	})
})
