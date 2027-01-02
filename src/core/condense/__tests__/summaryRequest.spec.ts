// cd src && npx vitest run core/condense/__tests__/summaryRequest.spec.ts

// What the summary request carries: the clears regular requests use, and a size that fits the
// context window of the model that writes the summary. The tokenizer runs for real.

import { TelemetryService } from "@tumble-code/telemetry"

import type { ApiHandler } from "../../../api"
import { tiktokenPerBlock } from "../../../utils/tiktoken"
import { MICROCOMPACT_CLEARED_PLACEHOLDER } from "../../context-management/microcompact"
import { reasoningTrimKey, trimReasoningText } from "../../context-management/reasoningTrim"
import type { ApiMessage } from "../../task-persistence/apiMessages"
import { SHORTENED_RESULT_NOTICE } from "../fitSummaryRequest"
import { summarizeConversation } from "../index"

const CONTEXT_WINDOW = 40_000
/** The window without the 10% buffer and the model's output. */
const ALLOWED_TOKENS = 35_000

/** `lines` lines of about 10 tokens each. */
const output = (tag: string, lines: number) =>
	Array.from({ length: lines }, (_, i) => `${tag} row ${i} holds ${i * 7919}`).join("\n")

let ts = 0
const toolTurn = (results: Record<string, string>): ApiMessage[] => [
	{
		role: "assistant",
		content: Object.keys(results).map((id) => ({ type: "tool_use", id, name: "read_file", input: {} })),
		ts: ++ts,
	},
	{
		role: "user",
		content: Object.entries(results).map(([id, content]) => ({ type: "tool_result", tool_use_id: id, content })),
		ts: ++ts,
	},
]
const task = (): ApiMessage => ({ role: "user", content: "the task", ts: ++ts })

/** Runs a condense and returns what the model was sent, as one text per block. */
async function condense(
	messages: ApiMessage[],
	options: { clearedIds?: string[]; preserveReasoning?: boolean; toolDescription?: string } = {},
) {
	const sent: { content: string | { text?: string }[] }[][] = []
	const apiHandler = {
		createMessage: (_systemPrompt: string, requestMessages: (typeof sent)[number]) => {
			sent.push(requestMessages)
			return (async function* () {
				yield { type: "text", text: "A summary" }
			})()
		},
		countTokens: async () => 0,
		getModel: () => ({
			id: "writer",
			info: {
				contextWindow: CONTEXT_WINDOW,
				maxTokens: 1_000,
				supportsPromptCache: false,
				preserveReasoning: options.preserveReasoning,
			},
		}),
	} as unknown as ApiHandler

	const before = structuredClone(messages)
	const result = await summarizeConversation({
		messages,
		clearedIds: new Set(options.clearedIds),
		apiHandler,
		systemPrompt: "system",
		taskId: "summary-request",
		metadata: {
			taskId: "summary-request",
			tools: [{ type: "function", function: { name: "tool", description: options.toolDescription } }],
		},
	})
	expect(messages).toEqual(before)

	const texts = sent[0].flatMap(({ content }) =>
		typeof content === "string" ? [content] : content.map(({ text }) => text ?? ""),
	)
	const counts = await tiktokenPerBlock(texts.map((text) => ({ type: "text", text })))
	return { result, texts, tokens: counts.reduce((sum, count) => sum + count, 0) }
}

const resultFor = (texts: string[], tag: string) => texts.find((text) => text.includes(`${tag} row 0 `))

describe("the summary request", () => {
	beforeAll(() => {
		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}
	})

	it("carries the cleared results and trimmed reasoning of regular requests, the kept messages stay whole", async () => {
		const reasoning = Array.from({ length: 12 }, (_, i) => `Paragraph ${i}. ${"Let me look. ".repeat(20)}`).join(
			"\n\n",
		)
		const thinking = {
			role: "assistant",
			content: [{ type: "reasoning", text: reasoning }],
			ts: ++ts,
		} as unknown as ApiMessage
		const messages = [
			task(),
			thinking,
			...["r1", "r2", "r3", "r4", "r5"].flatMap((id) => toolTurn({ [id]: output(id, 5) })),
		]

		// r5 is in the raw tail the condense keeps.
		const { result, texts } = await condense(messages, { clearedIds: ["r1", "r5", reasoningTrimKey(thinking.ts!)] })

		expect(texts.filter((text) => text.includes(MICROCOMPACT_CLEARED_PLACEHOLDER))).toHaveLength(2)
		expect(resultFor(texts, "r1")).toBeUndefined()
		expect(resultFor(texts, "r2")).toContain(output("r2", 5))
		expect(texts).toContain(trimReasoningText(reasoning))
		expect(result.messages.at(-1)).toBe(messages.at(-1))
	})

	it("is not cut when its plain token count fits", async () => {
		const messages = [task(), ...toolTurn({ a: output("a", 1_200) }), ...toolTurn({ b: output("b", 1_200) })]

		const { texts, tokens } = await condense(messages)

		// Over the allowance on the 1.5x scale of ApiHandler.countTokens.
		expect(tokens * 1.5).toBeGreaterThan(ALLOWED_TOKENS)
		expect(resultFor(texts, "a")).toContain(output("a", 1_200))
		expect(resultFor(texts, "b")).toContain(output("b", 1_200))
	})

	it("shortens only the oldest of two huge results in the newest turn when that is enough", async () => {
		const messages = [
			task(),
			...toolTurn({ small: output("small", 5) }),
			...toolTurn({
				"first-huge-result": output("first-huge-result", 2_500),
				"second-huge-result": output("second-huge-result", 2_000),
			}),
		]

		const { texts, tokens } = await condense(messages)

		expect(tokens).toBeLessThanOrEqual(ALLOWED_TOKENS)
		expect(resultFor(texts, "small")).toContain(output("small", 5))
		expect(resultFor(texts, "second-huge-result")).toContain(output("second-huge-result", 2_000))
		const shortened = resultFor(texts, "first-huge-result")!
		expect(shortened.startsWith(SHORTENED_RESULT_NOTICE)).toBe(true)
		// 20 lines from each end, the first one being the "[Tool Result]" header.
		expect(shortened).toContain("first-huge-result row 18 ")
		expect(shortened).toContain(`first-huge-result row 2499 holds ${2499 * 7919}`)
		expect(shortened).not.toContain("first-huge-result row 1000 ")
	})

	it("shortens further when many medium results still do not fit", async () => {
		const ids = Array.from({ length: 50 }, (_, i) => `m${i}`)
		const messages = [task(), ...ids.flatMap((id) => toolTurn({ [id]: output(id, 100) }))]

		const { texts, tokens } = await condense(messages)

		expect(tokens).toBeLessThanOrEqual(ALLOWED_TOKENS)
		expect(resultFor(texts, "m0")!.length).toBeLessThan(1_300)
		expect(resultFor(texts, "m49")).toContain(output("m49", 100))
	})

	describe("with messages hidden by an earlier truncation", () => {
		const history = (hiddenLines: number): ApiMessage[] => [
			task(),
			...toolTurn({ hidden: output("hidden", hiddenLines) }).map((m) => ({ ...m, truncationParent: "t1" })),
			{ role: "user", content: "marker", isTruncationMarker: true, truncationId: "t1", ts: ++ts },
			...toolTurn({ visible: output("visible", 1_000) }),
		]

		it("keeps them while the request fits", async () => {
			const { texts } = await condense(history(1_000))
			expect(resultFor(texts, "hidden")).toContain(output("hidden", 1_000))
		})

		it("leaves them out before it shortens anything when it does not", async () => {
			const { texts } = await condense(history(4_000))
			expect(resultFor(texts, "hidden")).toBeUndefined()
			expect(resultFor(texts, "visible")).toContain(output("visible", 1_000))
		})
	})

	it("excludes stripped metadata.tools JSON from fixedText", async () => {
		const { texts } = await condense([task(), ...toolTurn({ a: output("a", 2_000) })], {
			toolDescription: output("schema", 2_000),
		})

		expect(resultFor(texts, "a")!.startsWith(SHORTENED_RESULT_NOTICE)).toBe(false)
	})

	it("falls back to dropping oldest non-summary messages and truncating text blocks when still over budget", async () => {
		const messages: ApiMessage[] = [
			{ role: "user", content: output("old-text", 2_500), ts: ++ts },
			{ role: "assistant", content: output("mid-text", 2_500), ts: ++ts },
			{ role: "user", content: "recent turn", ts: ++ts },
		]

		const { texts, tokens } = await condense(messages)
		expect(tokens).toBeLessThanOrEqual(ALLOWED_TOKENS)
		// The final condense instruction message is always preserved.
		expect(texts[texts.length - 1]).toContain("Your task is to create a detailed summary")
	})

	it.each([
		[true, "is sent back", true],
		[undefined, "is not sent back", false],
	])("counts reasoning only when it is (preserveReasoning: %s, %s)", async (preserveReasoning, _, shortens) => {
		const thinking = {
			role: "assistant",
			content: [{ type: "reasoning", text: output("thought", 2_000) }],
			ts: ++ts,
		} as unknown as ApiMessage

		const { texts } = await condense([task(), thinking, ...toolTurn({ a: output("a", 2_000) })], {
			preserveReasoning,
		})

		expect(resultFor(texts, "a")!.startsWith(SHORTENED_RESULT_NOTICE)).toBe(shortens)
	})
})
