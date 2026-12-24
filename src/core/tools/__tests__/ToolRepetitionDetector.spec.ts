import type { ToolName } from "@tumble-code/types"

import type { McpToolUse, ToolResponse, ToolUse } from "../../../shared/tools"

import { ToolRepetitionDetector } from "../ToolRepetitionDetector"

vitest.mock("../../../i18n", () => ({
	t: (key: string, options?: { toolName?: string }) => `${key} (${options?.toolName})`,
}))

function createToolUse(
	name: string,
	params: Record<string, string> = {},
	nativeArgs?: Record<string, unknown>,
): ToolUse {
	return {
		type: "tool_use",
		name: name as ToolName,
		params,
		partial: false,
		...(nativeArgs ? { nativeArgs } : {}),
	} as ToolUse
}

/** Whether each call in turn was allowed. */
const allowed = (detector: ToolRepetitionDetector, calls: ToolUse[]) =>
	calls.map((call) => detector.check(call).allowExecution)

const repeat = (call: ToolUse, times: number) => Array.from({ length: times }, () => call)

describe("ToolRepetitionDetector", () => {
	const read = createToolUse("read_file", { path: "a.ts" })

	it.each([
		[1, [true, false]],
		[2, [true, true, false]],
		[undefined, [true, true, true, false]],
		[0, [true, true, true, true, true, true]],
		[-1, [true, true, true, true, true, true]],
	])("with limit %s stops the identical call at %j", (limit, expected) => {
		expect(allowed(new ToolRepetitionDetector(limit), repeat(read, expected.length))).toEqual(expected)
	})

	it("asks the user, naming the tool, when it stops a call", () => {
		const detector = new ToolRepetitionDetector(1)
		detector.check(read)

		expect(detector.check(read)).toEqual({
			allowExecution: false,
			askUser: {
				messageKey: "mistake_limit_reached",
				messageDetail: "tools:toolRepetitionLimitReached (read_file)",
			},
			repeatedTrip: false,
		})
	})

	it("starts counting again after a stop", () => {
		expect(allowed(new ToolRepetitionDetector(2), repeat(read, 6))).toEqual([true, true, false, true, true, false])
	})

	it("starts counting again after a different call", () => {
		const other = createToolUse("read_file", { path: "b.ts" })

		expect(allowed(new ToolRepetitionDetector(2), [read, read, other, read, read])).toEqual([
			true,
			true,
			true,
			true,
			true,
		])
	})

	it.each([
		[
			"the same params in another key order",
			createToolUse("x", { a: "1", b: "2" }),
			createToolUse("x", { b: "2", a: "1" }),
			true,
		],
		["empty nativeArgs and none", createToolUse("x", {}, {}), createToolUse("x"), true],
		[
			"the same nativeArgs",
			createToolUse("x", {}, { files: [{ path: "a" }] }),
			createToolUse("x", {}, { files: [{ path: "a" }] }),
			true,
		],
		[
			"different nativeArgs",
			createToolUse("x", {}, { files: [{ path: "a" }] }),
			createToolUse("x", {}, { files: [{ path: "b" }] }),
			false,
		],
		["different tool names", createToolUse("x", { a: "1" }), createToolUse("y", { a: "1" }), false],
	])("treats calls with %s as identical: %s", (_, first, second, identical) => {
		expect(allowed(new ToolRepetitionDetector(1), [first, second])).toEqual([true, !identical])
	})

	describe("repeatedTrip", () => {
		const tripOnce = (detector: ToolRepetitionDetector, call: ToolUse) => {
			for (;;) {
				const result = detector.check(call)
				if (!result.allowExecution) return result
			}
		}

		it("is false on the first trip and true when the same call trips again", () => {
			const detector = new ToolRepetitionDetector(3)
			const call = createToolUse("read_file", { path: "a.ts" })

			expect(tripOnce(detector, call).repeatedTrip).toBe(false)
			expect(tripOnce(detector, call).repeatedTrip).toBe(true)
		})

		it("a different call between the trips starts over", () => {
			const detector = new ToolRepetitionDetector(3)
			const call = createToolUse("read_file", { path: "a.ts" })

			tripOnce(detector, call)
			detector.check(createToolUse("read_file", { path: "b.ts" }))

			expect(tripOnce(detector, call).repeatedTrip).toBe(false)
		})
	})

	// Every wait_for_subagents call has the same (empty) arguments but a
	// different result: repeating it is its normal use.
	describe("wait_for_subagents", () => {
		it("never trips on repeated calls, and does not count toward another tool's run", () => {
			const detector = new ToolRepetitionDetector(2)
			for (let i = 0; i < 5; i++) {
				expect(detector.check(createToolUse("wait_for_subagents")).allowExecution).toBe(true)
			}
			expect(detector.check(createToolUse("read_file")).allowExecution).toBe(true)
			expect(detector.check(createToolUse("wait_for_subagents")).allowExecution).toBe(true)
			expect(detector.check(createToolUse("read_file")).allowExecution).toBe(true)
			expect(detector.check(createToolUse("read_file")).allowExecution).toBe(true)
			expect(detector.check(createToolUse("read_file")).allowExecution).toBe(false)
		})
	})

	describe("recordResult", () => {
		const call = createToolUse("execute_command", { command: "sleep 300; tail -1 build.log" })

		/** Whether each check of the same call was allowed, given the result of every call that ran. */
		const run = (results: ToolResponse[]): boolean[] => {
			const detector = new ToolRepetitionDetector(3)
			const flags: boolean[] = []
			for (const result of results) {
				const { allowExecution } = detector.check(call)
				flags.push(allowExecution)
				if (allowExecution) {
					detector.recordResult(call, result)
				}
			}
			return flags
		}

		const screenshot = (data: string): ToolResponse => [
			{ type: "text", text: "shot" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data } },
		]

		it.each([
			["every result different", ["a", "b", "c", "d", "e", "f"], [true, true, true, true, true, true]],
			["every result identical", ["a", "a", "a", "a"], [true, true, true, false]],
			[
				"the run restarts when the result changes",
				["a", "a", "b", "b", "b", "b"],
				[true, true, true, true, true, false],
			],
			[
				"an image that changes counts as a different result",
				[screenshot("1"), screenshot("2"), screenshot("3"), screenshot("4")],
				[true, true, true, true],
			],
		])("%s", (_, results, expected) => {
			expect(run(results)).toEqual(expected)
		})

		it("ignores a result recorded for another call", () => {
			const detector = new ToolRepetitionDetector(3)
			const flags: boolean[] = []
			const poll = (result: string) => {
				const { allowExecution } = detector.check(call)
				flags.push(allowExecution)
				if (allowExecution) {
					detector.recordResult(call, result)
				}
			}

			poll("a")
			detector.recordResult(createToolUse("read_file", { path: "b.ts" }), "zzz")
			poll("a")
			poll("a")
			poll("a")

			expect(flags).toEqual([true, true, true, false])
		})
	})

	describe("a repeated cycle of turns", () => {
		type Call = ToolUse | McpToolUse
		const a = createToolUse("read_file", { path: "a.ts" })
		const b = createToolUse("read_file", { path: "b.ts" })
		const c = createToolUse("search_files", { regex: "x" })
		const d = createToolUse("read_file", { path: "d.ts" })
		const wait = createToolUse("wait_for_subagents")
		const mcp = (query: string): McpToolUse => ({
			type: "mcp_tool_use",
			name: "mcp_srv_find",
			serverName: "srv",
			toolName: "find",
			arguments: { query },
			partial: false,
		})

		/** Runs the turns; a call returns "same" unless the turn gives it another result. */
		const runTurns = (detector: ToolRepetitionDetector, turns: (Call | [Call, string])[][]) =>
			turns.map((turn) => {
				detector.startTurn()
				return turn.map((entry) => {
					const [call, result] = Array.isArray(entry) ? entry : [entry, "same"]
					const { allowExecution } = detector.check(call)
					detector.recordResult(call, allowExecution ? result : "stopped")
					return allowExecution
				})
			})

		/** `turn:call` (from 1) of every stopped call. */
		const stops = (limit: number, turns: (Call | [Call, string])[][]) =>
			runTurns(new ToolRepetitionDetector(limit), turns).flatMap((flags, turn) =>
				flags.flatMap((allowed, call) => (allowed ? [] : [`${turn + 1}:${call + 1}`])),
			)

		const times = <T>(count: number, turn: T[]) => Array.from({ length: count }, () => turn)

		const cycles = <T>(count: number, ...turns: T[][]) => Array.from({ length: count }, () => turns).flat()

		it.each<[string, number, (Call | [Call, string])[][], string[]]>([
			["stops the call that completes the repeat, then counts again", 3, times(8, [a, b, c]), ["4:3", "8:3"]],
			[
				"ignores the order of the calls",
				3,
				[
					[a, b, c],
					[b, c, a],
					[c, a, b],
					[b, a, c],
				],
				["4:3"],
			],
			[
				"ignores a call made twice in a turn",
				2,
				[
					[a, b],
					[a, a, b],
					[a, b, b, a],
				],
				["3:2"],
			],
			["ignores requests without calls", 2, [[a, b], [], [a, b], [], [a, b]], ["5:2"]],
			["never stops with limit 0", 0, times(8, [a, b]), []],
			[
				"starts over after a turn with one more call",
				2,
				[
					[a, b],
					[a, b, c],
					[a, b],
					[a, b],
				],
				[],
			],
			[
				"starts over after a turn with one call less",
				2,
				[
					[a, b, c],
					[a, b],
					[a, b, c],
					[a, b, c],
				],
				[],
			],
			[
				"starts over after a turn with another call",
				2,
				[
					[a, b],
					[a, b],
					[a, d],
					[a, b],
					[a, b],
				],
				[],
			],
			[
				"starts over when one result changes",
				3,
				[
					[a, b],
					[a, b],
					[a, [b, "new"]],
					[a, [b, "new"]],
					[a, [b, "new"]],
					[a, [b, "new"]],
				],
				["6:2"],
			],
			[
				"lets the turn go on when a result already changed in it",
				2,
				[
					[a, b],
					[a, b],
					[[a, "new"], b],
				],
				[],
			],
			["leaves out turns that wait for subagents", 2, times(4, [a, wait, b]), []],
			["counts an MCP call as part of the turn", 2, times(3, [a, b, mcp("x")]), ["3:3"]],
			[
				"sees a different MCP call as a different turn",
				2,
				[
					[a, b, mcp("1")],
					[a, b, mcp("2")],
					[a, b, mcp("3")],
				],
				[],
			],
			["does not count a repeated MCP call alone", 2, times(8, [mcp("x")]), []],
			["stops a cycle of two single calls, then counts again", 3, cycles(8, [a], [b]), ["8:1", "16:1"]],
			["stops a cycle of three turns", 3, cycles(5, [a, c], [b], [d]), ["12:1"]],
			["stops a cycle with two equal turns once a different one comes", 2, cycles(4, [a], [b], [b]), ["10:1"]],
			["does not know a cycle of four turns", 1, cycles(4, [a], [b], [c], [d]), []],
			["ignores the order of the calls in a cycle", 1, [[a, b], [c], [b, a], [c]], ["4:1"]],
			["never stops a cycle with limit 0", 0, cycles(8, [a], [b]), []],
			["leaves out cycles that wait for subagents", 1, cycles(4, [a], [wait]), []],
			["counts an MCP call in a cycle", 2, cycles<Call>(3, [mcp("x")], [a]), ["6:1"]],
			[
				"starts a cycle over when a result changes in it",
				2,
				[[a], [b], ...cycles<Call | [Call, string]>(4, [a], [[b, "new"]])],
				["8:1"],
			],
			[
				"starts a cycle over after another turn",
				2,
				[...cycles(2, [a], [b]), [a], [d], ...cycles(2, [a], [b])],
				[],
			],
			[
				"does not take one call with alternating results for a cycle",
				2,
				cycles<Call | [Call, string]>(6, [[a, "x"]], [[a, "y"]]),
				[],
			],
		])("%s", (_, limit, turns, expected) => {
			expect(stops(limit, turns)).toEqual(expected)
		})

		const stopTurn = (detector: ToolRepetitionDetector) => {
			runTurns(detector, times(2, [a, b, c]))
			detector.startTurn()
			detector.check(a)
			detector.check(b)
			return detector.check(c)
		}

		it("names each tool of the turn once", () => {
			expect(stopTurn(new ToolRepetitionDetector(2))).toEqual({
				allowExecution: false,
				askUser: {
					messageKey: "mistake_limit_reached",
					messageDetail: "tools:toolRepetitionLimitReached (read_file, search_files)",
				},
				repeatedTrip: false,
				cycleToolNames: "read_file, search_files",
			})
		})

		it.each<[string, Call[], boolean]>([
			["nothing else", [], true],
			["one of the stopped calls", [a], true],
			["another call", [d], false],
		])("with %s between two stops", (_, between, repeatedTrip) => {
			const detector = new ToolRepetitionDetector(2)
			stopTurn(detector)
			runTurns(detector, [between])

			expect(stopTurn(detector).repeatedTrip).toBe(repeatedTrip)
		})

		it("names the tools of the whole cycle and knows it again at another of its turns", () => {
			const detector = new ToolRepetitionDetector(1)
			runTurns(detector, [[a], [c], [a]])
			detector.startTurn()
			expect(detector.check(c)).toMatchObject({ repeatedTrip: false, cycleToolNames: "search_files, read_file" })

			runTurns(detector, [[c], [a], [c]])
			detector.startTurn()
			expect(detector.check(a)).toMatchObject({ allowExecution: false, repeatedTrip: true })
		})
	})
})
