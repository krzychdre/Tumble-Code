import stringify from "safe-stable-stringify"
import { McpToolUse, ToolResponse, ToolUse } from "../../shared/tools"
import { t } from "../../i18n"

/** The different calls of one turn, serialized, each with its last result (none until it ran). */
type TurnCalls = Map<string, { name: string; result?: string }>

/** The lengths of the recognised cycles, in turns. */
const PERIODS = [1, 2, 3]

/**
 * Class for detecting repeated identical tool calls
 * to prevent the AI from getting stuck in a loop.
 *
 * Two things count as a repeat: the same call directly after itself, and a cycle
 * of 1 to 3 turns, each making the same set of calls, in any order, as the turn
 * one cycle earlier. A result that changed starts the count over.
 */
export class ToolRepetitionDetector {
	private previousToolCallJson: string | null = null
	// Result of the previous identical call.
	private previousResultJson: string | null = null
	private consecutiveIdenticalToolCallCount: number = 0
	private readonly consecutiveIdenticalToolCallLimit: number

	private turnCalls: TurnCalls = new Map()
	// As many as the longest period, newest first.
	private previousTurns: TurnCalls[] = []
	// Per entry of PERIODS: how many turns in a row were identical to the turn one period before them.
	private identicalTurnCounts: number[] = []

	// The calls stopped by the last trip, kept until a call outside them comes:
	// a second trip before that means the hint after the first one did not help.
	private lastTrippedCalls: Set<string> | null = null

	/**
	 * Creates a new ToolRepetitionDetector
	 * @param limit The maximum number of identical consecutive tool calls (or cycles of turns) allowed
	 */
	constructor(limit: number = 3) {
		this.consecutiveIdenticalToolCallLimit = limit
	}

	/** Marks the start of a request; the calls checked until the next one are one turn. */
	public startTurn(): void {
		// A failed request or a text-only answer is no turn of calls.
		if (this.turnCalls.size === 0) {
			return
		}
		this.identicalTurnCounts = PERIODS.map((period) => this.countIdenticalTurns(period))
		this.previousTurns = [this.turnCalls, ...this.previousTurns].slice(0, PERIODS.length)
		this.turnCalls = new Map()
	}

	/**
	 * Checks if the current tool call repeats the previous one, or completes a
	 * repeated cycle of turns, and determines if execution should be allowed.
	 * Calls run while the answer still streams, so a repeated cycle is stopped at
	 * the call that completes its last turn.
	 *
	 * @param currentToolCallBlock The current tool call. An MCP call counts only as part of its turn.
	 * @returns Object indicating if execution is allowed and a message to show if not
	 */
	public check(currentToolCallBlock: ToolUse | McpToolUse): {
		allowExecution: boolean
		askUser?: {
			messageKey: string
			messageDetail: string
		}
		/** The same call (or cycle) was already stopped once, with no other call since. */
		repeatedTrip?: boolean
		/** Set when a cycle of turns was stopped: the names of its tools. */
		cycleToolNames?: string
	} {
		// wait_for_subagents takes no arguments, so every call looks the same,
		// yet each returns a different result (the next subagent that
		// finished). Calling it again and again is its normal use. A model
		// that calls it with nothing to wait for counts a mistake in the tool.
		if (currentToolCallBlock.name === "wait_for_subagents") {
			this.resetCounts()
			return { allowExecution: true }
		}

		// Serialize the block to a canonical JSON string for comparison
		const currentToolCallJson = this.serializeToolUse(currentToolCallBlock)
		if (!this.lastTrippedCalls?.has(currentToolCallJson)) {
			this.lastTrippedCalls = null
		}

		if (currentToolCallBlock.type === "tool_use") {
			// Compare with previous tool call
			if (this.previousToolCallJson === currentToolCallJson) {
				this.consecutiveIdenticalToolCallCount++
			} else {
				this.consecutiveIdenticalToolCallCount = 0 // Reset to 0 for a new tool
				this.previousToolCallJson = currentToolCallJson
				this.previousResultJson = null
			}

			if (this.isLimitReached(this.consecutiveIdenticalToolCallCount)) {
				return this.trip(new Set([currentToolCallJson]), currentToolCallBlock.name)
			}
		}

		this.turnCalls.set(currentToolCallJson, { name: currentToolCallBlock.name })
		const period = this.findRepeatedPeriod()
		if (period) {
			const cycle = [this.turnCalls, ...this.previousTurns.slice(0, period - 1)].flatMap((turn) => [...turn])
			const cycleToolNames = [...new Set(cycle.map(([, { name }]) => name))].join(", ")
			return { ...this.trip(new Set(cycle.map(([json]) => json)), cycleToolNames), cycleToolNames }
		}

		// Execution is allowed
		return { allowExecution: true }
	}

	/**
	 * What the call last passed to `check` returned. A repeat with a different
	 * result than the one before is watching something change (a poll of a
	 * running job), so the run of identical calls starts over.
	 */
	public recordResult(toolUse: ToolUse | McpToolUse, result: ToolResponse): void {
		const toolCallJson = this.serializeToolUse(toolUse)
		const resultJson = stringify(result)

		const turnCall = this.turnCalls.get(toolCallJson)
		if (turnCall) {
			turnCall.result = resultJson
		}

		if (toolCallJson !== this.previousToolCallJson) {
			return
		}
		if (this.previousResultJson !== null && this.previousResultJson !== resultJson) {
			this.consecutiveIdenticalToolCallCount = 0
		}
		this.previousResultJson = resultJson
	}

	/** The period of the cycle that the current turn completes once too often, if any. */
	private findRepeatedPeriod(): number | undefined {
		return PERIODS.find((period) => {
			// The same calls as in the turn before can only be period 1; one call made alone is counted by `check`.
			const canComplete = period === 1 ? this.turnCalls.size > 1 : !this.makesCallsOf(this.previousTurns[0])
			return canComplete && this.isLimitReached(this.countIdenticalTurns(period) / period)
		})
	}

	/** How many turns in a row, up to this one, were identical to the turn `period` turns before them. */
	private countIdenticalTurns(period: number): number {
		const earlierTurn: TurnCalls | undefined = this.previousTurns[period - 1]
		const identical =
			this.makesCallsOf(earlierTurn) &&
			// A call without a result has not run yet: assume the result it had.
			[...this.turnCalls].every(
				([json, { result }]) => result === undefined || result === earlierTurn?.get(json)?.result,
			)
		return identical ? this.identicalTurnCounts[period - 1] + 1 : 0
	}

	private makesCallsOf(turn: TurnCalls | undefined): boolean {
		return turn?.size === this.turnCalls.size && [...this.turnCalls.keys()].every((json) => turn.has(json))
	}

	/** 0 means unlimited. */
	private isLimitReached(count: number): boolean {
		return this.consecutiveIdenticalToolCallLimit > 0 && count >= this.consecutiveIdenticalToolCallLimit
	}

	private trip(calls: Set<string>, toolName: string) {
		// Reset counters to allow recovery if user guides the AI past this point
		this.resetCounts()
		const repeatedTrip = this.lastTrippedCalls !== null
		this.lastTrippedCalls = calls

		return {
			allowExecution: false,
			askUser: {
				messageKey: "mistake_limit_reached",
				messageDetail: t("tools:toolRepetitionLimitReached", { toolName }),
			},
			repeatedTrip,
		}
	}

	private resetCounts(): void {
		this.previousToolCallJson = null
		this.previousResultJson = null
		this.consecutiveIdenticalToolCallCount = 0
		this.turnCalls = new Map()
		this.previousTurns = []
	}

	/**
	 * Serializes a tool call into a canonical JSON string for comparison
	 *
	 * @param toolUse The tool call to serialize
	 * @returns JSON string representation of the tool use with sorted parameter keys
	 */
	private serializeToolUse(toolUse: ToolUse | McpToolUse): string {
		const toolObject: Record<string, any> =
			toolUse.type === "mcp_tool_use"
				? { name: toolUse.name, arguments: toolUse.arguments }
				: { name: toolUse.name, params: toolUse.params }

		// Only include nativeArgs if it has content
		if (toolUse.type === "tool_use" && toolUse.nativeArgs && Object.keys(toolUse.nativeArgs).length > 0) {
			toolObject.nativeArgs = toolUse.nativeArgs
		}

		return stringify(toolObject)
	}
}
