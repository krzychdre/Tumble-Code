import { act, renderHook } from "@/utils/test-utils"
import type { ClineMessage } from "@tumble-code/types"

import { vscode } from "@src/utils/vscode"
import { useChatComposer } from "../useChatComposer"

vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))

const createAsk = (clineAsk: string | undefined) => {
	const clineAskRef = { current: clineAsk as any }
	return {
		clineAsk: clineAsk as any,
		clineAskRef,
		setClineAsk: vi.fn((v: any) => {
			clineAskRef.current = v
		}),
		enableButtons: true,
		setEnableButtons: vi.fn(),
		primaryButtonText: undefined,
		primaryButtonKind: undefined,
		secondaryButtonText: undefined,
		secondaryButtonKind: undefined,
		sendingDisabled: false,
		setSendingDisabled: vi.fn(),
		isStreaming: false,
		isTaskBusy: false,
		markLastAskAnswered: vi.fn(),
		clearApprovalButtons: vi.fn(),
	}
}

describe("useChatComposer", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("does not reset input or mark answered when ask is not a text-response ask", () => {
		const ask = createAsk("api_req_failed")
		const messages: ClineMessage[] = [{ ts: 1, type: "ask", ask: "api_req_failed", text: "boom" }]
		const { result } = renderHook(() =>
			useChatComposer({
				ask,
				messages,
				taskTs: 1,
				apiProvider: "anthropic",
				parentTaskId: undefined,
				messageQueueLength: 0,
				isProfileDisabled: false,
				alwaysAllowModeSwitch: false,
				clearSubagents: vi.fn(),
				switchToMode: vi.fn(),
			}),
		)

		act(() => {
			result.current.setInputValue("keep me")
			result.current.setSelectedImages(["img-1"])
		})
		act(() => {
			result.current.handleSendMessage("keep me", ["img-1"])
		})

		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "askResponse" }))
		expect(ask.markLastAskAnswered).not.toHaveBeenCalled()
		expect(result.current.inputValue).toBe("keep me")
		expect(result.current.selectedImages).toEqual(["img-1"])
	})

	it("preserves both inputValue and selectedImages on suggestion click", () => {
		const ask = createAsk("followup")
		const messages: ClineMessage[] = [{ ts: 1, type: "ask", ask: "followup", text: "question?" }]
		const { result } = renderHook(() =>
			useChatComposer({
				ask,
				messages,
				taskTs: 1,
				apiProvider: "anthropic",
				parentTaskId: undefined,
				messageQueueLength: 0,
				isProfileDisabled: false,
				alwaysAllowModeSwitch: false,
				clearSubagents: vi.fn(),
				switchToMode: vi.fn(),
			}),
		)

		act(() => {
			result.current.setInputValue("draft")
			result.current.setSelectedImages(["data:image/png;base64,abc"])
			result.current.handleSuggestionClick({ answer: "Option A" })
		})

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "askResponse",
			askResponse: "messageResponse",
			text: "Option A",
			images: [],
		})
		expect(result.current.inputValue).toBe("draft")
		expect(result.current.selectedImages).toEqual(["data:image/png;base64,abc"])
	})
})
