import { renderHook } from "@/utils/test-utils"
import type { ClineMessage } from "@tumble-code/types"

import { useAskButtons } from "../useAskButtons"

const baseOptions = {
	currentTaskItem: { id: "t1", number: 1, ts: 1, task: "test", tokensIn: 0, tokensOut: 0, totalCost: 0 },
	messageQueueLength: 0,
	playSound: vi.fn(),
	t: (key: string) => key,
}

describe("useAskButtons", () => {
	it("handles malformed JSON in tool asks and api_req_started without throwing", () => {
		const messages: ClineMessage[] = [
			{ ts: 1, type: "say", say: "api_req_started", text: "{bad json" },
			{ ts: 2, type: "ask", ask: "tool", text: "{not valid json" },
		]

		const { result } = renderHook(() =>
			useAskButtons({
				...baseOptions,
				messages,
				modifiedMessages: messages,
			}),
		)

		expect(result.current.clineAsk).toBe("tool")
		expect(result.current.primaryButtonKind).toBe("approve")
		expect(result.current.isStreaming).toBe(false)
	})

	it("clears approval buttons when lastMessage is an answered ask", () => {
		const unanswered: ClineMessage[] = [{ ts: 1, type: "ask", ask: "command", text: "ls" }]
		const { result, rerender } = renderHook(
			({ messages }) =>
				useAskButtons({
					...baseOptions,
					messages,
					modifiedMessages: messages,
				}),
			{ initialProps: { messages: unanswered } },
		)

		expect(result.current.clineAsk).toBe("command")
		expect(result.current.enableButtons).toBe(true)
		expect(result.current.primaryButtonText).toBe("chat:runCommand.title")

		const answered: ClineMessage[] = [{ ts: 1, type: "ask", ask: "command", text: "ls", isAnswered: true }]
		rerender({ messages: answered })

		expect(result.current.clineAsk).toBeUndefined()
		expect(result.current.enableButtons).toBe(false)
		expect(result.current.primaryButtonText).toBeUndefined()
		expect(result.current.secondaryButtonText).toBeUndefined()
	})
})
