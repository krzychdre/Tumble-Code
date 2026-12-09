import type { ClineMessage } from "@tumble-code/types"

import { detectAgentState } from "../agent-state.js"
import { taskCompleted } from "../events.js"

function createMessage(overrides: Partial<ClineMessage>): ClineMessage {
	return { ts: Date.now() + Math.random() * 1000, type: "say", ...overrides }
}

describe("taskCompleted", () => {
	it("returns true for completion_result", () => {
		const previous = detectAgentState([createMessage({ type: "say", say: "text", text: "working" })])
		const current = detectAgentState([createMessage({ type: "ask", ask: "completion_result", partial: false })])

		expect(taskCompleted(previous, current)).toBe(true)
	})

	it("returns true for resume_completed_task", () => {
		const previous = detectAgentState([createMessage({ type: "say", say: "text", text: "working" })])
		const current = detectAgentState([createMessage({ type: "ask", ask: "resume_completed_task", partial: false })])

		expect(taskCompleted(previous, current)).toBe(true)
	})

	// The core marks a completion that took a queued message (one sent from
	// the cloud web page while the task worked) answered: the task goes on.
	it("returns false for a completion that was answered at once", () => {
		const previous = detectAgentState([createMessage({ type: "say", say: "text", text: "working" })])
		const current = detectAgentState([
			createMessage({ type: "ask", ask: "completion_result", partial: false, isAnswered: true }),
		])

		expect(taskCompleted(previous, current)).toBe(false)
	})

	it("returns false for recoverable idle asks", () => {
		const previous = detectAgentState([createMessage({ type: "say", say: "text", text: "working" })])
		const mistakeLimit = detectAgentState([
			createMessage({ type: "ask", ask: "mistake_limit_reached", partial: false }),
		])
		const apiFailed = detectAgentState([createMessage({ type: "ask", ask: "api_req_failed", partial: false })])

		expect(taskCompleted(previous, mistakeLimit)).toBe(false)
		expect(taskCompleted(previous, apiFailed)).toBe(false)
	})
})
