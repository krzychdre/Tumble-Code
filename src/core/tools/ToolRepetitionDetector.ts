import stringify from "safe-stable-stringify"
import { McpToolUse, ToolResponse, ToolUse } from "../../shared/tools"
import { t } from "../../i18n"

/** The different calls of one turn, serialized, each with its last result. */
type TurnCalls = Map<string, { name: string; result?: string }>

/**
 * Class for detecting repeated identical tool calls
 * to prevent the AI from getting stuck in a loop.
 *
 * Two things count as a repeat: the same call directly after itself, and a turn
 * of several calls that makes the same set of calls as the turn before it, in
 * any order. A result that changed starts the count over.
 */
export class ToolRepetitionDetector {
	private previousToolCallJson: string | null = null
	// Result of the previous identical call.
	private previousResultJson: string | null = null
	private consecutiveIdenticalToolCallCount: number = 0
	private readonly consecutiveIdenticalToolCallLimit: number

	private turnCalls: TurnCalls = new Map()
	private previousTurnCalls: TurnCalls = new Map()
	// How many turns before the previous one were identical to it.
	private identicalTurnCount: number = 0

	// The calls stopped by the last trip, kept until a call outside them comes:
	// a second trip before that means the hint after the first one did not help.
	private lastTrippedCalls: Set<string> | null = null

	/**
	 * Creates a new ToolRepetitionDetector
	 * @param limit The maximum number of identical consecutive tool calls (or turns) allowed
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
		this.identicalTurnCount = this.repeatsPreviousTurn() ? this.identicalTurnCount + 1 : 0
		this.previousTurnCalls = this.turnCalls
		this.turnCalls = new Map()
	}

	/**
	 * Checks if the current tool call repeats the previous one, or completes a
	 * repeat of the previous turn, and determines if execution should be allowed.
	 * Calls run while the answer still streams, so a repeated turn is stopped at
	 * the call that completes the set.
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
		/** The same call (or turn) was already stopped once, with no other call since. */
		repeatedTrip?: boolean
		/** Set when a whole turn was stopped: the names of its tools. */
		turnToolNames?: string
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

		// The result of the current call is not known yet: assume the one it had in the previous turn.
		this.turnCalls.set(currentToolCallJson, {
			name: currentToolCallBlock.name,
			result: this.previousTurnCalls.get(currentToolCallJson)?.result,
		})
		// A turn of one call is counted above.
		if (this.turnCalls.size > 1 && this.repeatsPreviousTurn() && this.isLimitReached(this.identicalTurnCount + 1)) {
			const toolNames = [...new Set([...this.turnCalls.values()].map(({ name }) => name))].join(", ")
			return { ...this.trip(new Set(this.turnCalls.keys()), toolNames), turnToolNames: toolNames }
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

	/** Whether this turn made the calls of the previous one, with the same results. */
	private repeatsPreviousTurn(): boolean {
		return (
			this.turnCalls.size === this.previousTurnCalls.size &&
			[...this.turnCalls].every(
				([json, { result }]) =>
					this.previousTurnCalls.has(json) && this.previousTurnCalls.get(json)?.result === result,
			)
		)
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
		this.previousTurnCalls = new Map()
		this.identicalTurnCount = 0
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
