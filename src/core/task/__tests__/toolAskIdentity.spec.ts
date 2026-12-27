import { getToolCallId, findToolAskIndexByCallId, resolveAskMessageTransition } from "../toolAskIdentity"

describe("getToolCallId", () => {
	it("returns the stamped toolCallId from a tool payload", () => {
		const text = JSON.stringify({ tool: "readFile", path: "src/a.ts", toolCallId: "call_1" })
		expect(getToolCallId(text)).toBe("call_1")
	})

	it("returns undefined when the payload has no toolCallId", () => {
		expect(getToolCallId(JSON.stringify({ tool: "readFile", path: "src/a.ts" }))).toBeUndefined()
	})

	it("returns undefined when toolCallId is an empty string", () => {
		expect(getToolCallId(JSON.stringify({ tool: "readFile", toolCallId: "" }))).toBeUndefined()
	})

	it("returns undefined for a payload without a string tool field", () => {
		expect(getToolCallId(JSON.stringify({ path: "src/a.ts", toolCallId: "call_1" }))).toBeUndefined()
	})

	it("returns undefined for unparseable or empty text", () => {
		expect(getToolCallId("{not json")).toBeUndefined()
		expect(getToolCallId("")).toBeUndefined()
		expect(getToolCallId(undefined)).toBeUndefined()
	})
})

describe("findToolAskIndexByCallId", () => {
	const toolAsk = (id: string) => ({
		type: "ask" as const,
		ask: "tool",
		text: JSON.stringify({ tool: "readFile", path: "src/a.ts", toolCallId: id }),
	})
	const sayMsg = () => ({ type: "say" as const, text: "intervening" })

	it("finds an ask:tool message by tool-call id even when it is not the tail", () => {
		const messages = [toolAsk("call_1"), sayMsg(), sayMsg()]
		expect(findToolAskIndexByCallId(messages, "call_1")).toBe(0)
	})

	it("returns the most recent match when several share an id is impossible - distinct ids resolve distinctly", () => {
		const messages = [toolAsk("call_1"), sayMsg(), toolAsk("call_2")]
		expect(findToolAskIndexByCallId(messages, "call_1")).toBe(0)
		expect(findToolAskIndexByCallId(messages, "call_2")).toBe(2)
	})

	it("returns -1 when no ask:tool carries the id", () => {
		expect(findToolAskIndexByCallId([toolAsk("call_1"), sayMsg()], "call_x")).toBe(-1)
	})

	it("returns -1 for an empty or undefined id", () => {
		expect(findToolAskIndexByCallId([toolAsk("call_1")], "")).toBe(-1)
		expect(findToolAskIndexByCallId([toolAsk("call_1")], undefined)).toBe(-1)
	})

	it("ignores say messages and only matches ask:tool", () => {
		const sayWithToolText = {
			type: "say" as const,
			say: "tool",
			text: JSON.stringify({ tool: "readFile", toolCallId: "call_1" }),
		}
		expect(findToolAskIndexByCallId([sayWithToolText], "call_1")).toBe(-1)
	})

	it("only scans the bounded lookback window from the tail", () => {
		// Place the match beyond the 50-message lookback window; it must not be found.
		const messages = [toolAsk("call_old"), ...Array.from({ length: 60 }, () => sayMsg())]
		expect(findToolAskIndexByCallId(messages, "call_old")).toBe(-1)
	})
})

describe("resolveAskMessageTransition", () => {
	const toolText = (toolCallId: string, extra: Record<string, unknown> = {}) =>
		JSON.stringify({ tool: "readFile", path: "src/a.ts", toolCallId, ...extra })

	const askMsg = (ask: string, text: string, partial?: boolean) => ({
		type: "ask" as const,
		ask,
		text,
		partial,
	})
	const sayMsg = (text = "intervening") => ({ type: "say" as const, text })

	it("returns insert_complete when partial is undefined", () => {
		expect(
			resolveAskMessageTransition([askMsg("command", "echo hi", false)], "command", "echo hi", undefined),
		).toEqual({ kind: "insert_complete" })
	})

	describe("partial = true", () => {
		it("updates a tracked tool placeholder by toolCallId even behind intervening says", () => {
			const messages = [askMsg("tool", toolText("call_1"), true), sayMsg("checkpoint"), sayMsg("reasoning")]
			expect(resolveAskMessageTransition(messages, "tool", toolText("call_1", { extra: 1 }), true)).toEqual({
				kind: "update_partial",
				index: 0,
				reason: "updating existing partial (by tool-call id)",
			})
		})

		it("updates the tail partial when it matches ask type and no toolCallId matches", () => {
			const messages = [sayMsg(), askMsg("command", "ec", true)]
			expect(resolveAskMessageTransition(messages, "command", "echo hi", true)).toEqual({
				kind: "update_partial",
				index: 1,
				reason: "updating existing partial",
			})
		})

		it("inserts a new partial when there is no matching toolCallId or tail partial", () => {
			const messages = [askMsg("command", "echo hi", false)]
			expect(resolveAskMessageTransition(messages, "command", "ls", true)).toEqual({
				kind: "insert_partial",
				reason: "new partial",
			})
		})

		it("inserts a new partial when the tail partial has a different ask type", () => {
			const messages = [askMsg("command", "ls", true)]
			expect(resolveAskMessageTransition(messages, "followup", "Q?", true)).toEqual({
				kind: "insert_partial",
				reason: "new partial",
			})
		})
	})

	describe("partial = false", () => {
		it("finalizes a tracked tool placeholder by toolCallId over the tail", () => {
			const messages = [
				askMsg("tool", toolText("call_1"), true),
				sayMsg("text"),
				askMsg("tool", toolText("call_2"), true),
			]
			expect(resolveAskMessageTransition(messages, "tool", toolText("call_1", { content: "ok" }), false)).toEqual(
				{
					kind: "finalize_existing",
					index: 0,
				},
			)
		})

		it("finalizes a tail partial of the same ask type", () => {
			const messages = [askMsg("command", "ls", true)]
			expect(resolveAskMessageTransition(messages, "command", "ls -la", false)).toEqual({
				kind: "finalize_existing",
				index: 0,
			})
		})

		it("deduplicates a finalized tail ask without toolCallId when text matches exactly", () => {
			const text = JSON.stringify({ tool: "codebaseSearch", query: "q" })
			expect(resolveAskMessageTransition([askMsg("tool", text, false)], "tool", text, false)).toEqual({
				kind: "finalize_existing",
				index: 0,
			})
			expect(
				resolveAskMessageTransition([askMsg("command", "echo hi", false)], "command", "echo hi", false),
			).toEqual({ kind: "finalize_existing", index: 0 })
		})

		it("inserts a new complete ask when tail finalized ask without toolCallId differs in text", () => {
			expect(resolveAskMessageTransition([askMsg("command", "ls", false)], "command", "pwd", false)).toEqual({
				kind: "insert_complete",
			})
		})

		it("does not merge two distinct toolCallIds even with identical content", () => {
			const messages = [askMsg("tool", toolText("call_a", { content: "same" }), false)]
			expect(
				resolveAskMessageTransition(messages, "tool", toolText("call_b", { content: "same" }), false),
			).toEqual({
				kind: "insert_complete",
			})
		})

		it("does not merge an id-less finalized tool ask with an id-bearing one", () => {
			const idless = JSON.stringify({ tool: "readFile", path: "src/a.ts" })
			expect(
				resolveAskMessageTransition([askMsg("tool", idless, false)], "tool", toolText("call_a"), false),
			).toEqual({
				kind: "insert_complete",
			})
			expect(
				resolveAskMessageTransition([askMsg("tool", toolText("call_a"), false)], "tool", idless, false),
			).toEqual({
				kind: "insert_complete",
			})
		})

		it("finalizes a finalized tail ask with the same toolCallId even when payload text differs", () => {
			const messages = [askMsg("tool", toolText("call_a"), false)]
			expect(
				resolveAskMessageTransition(messages, "tool", toolText("call_a", { reason: "full" }), false),
			).toEqual({
				kind: "finalize_existing",
				index: 0,
			})
		})

		it("inserts a new complete ask when history is empty", () => {
			expect(resolveAskMessageTransition([], "followup", "Q?", false)).toEqual({
				kind: "insert_complete",
			})
		})
	})
})
