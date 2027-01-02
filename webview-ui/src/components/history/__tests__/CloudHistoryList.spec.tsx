import { act, fireEvent, render, screen } from "@/utils/test-utils"

import { useExtensionSelector } from "@src/context/ExtensionStateContext"
import { vscode } from "@src/utils/vscode"

import { CloudHistoryList } from "../CloudHistoryList"

vi.mock("@src/context/ExtensionStateContext")
vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

const TASK = {
	id: "c-1",
	title: "Cloud task one",
	projectName: "Alpha",
	clientKind: "vscode",
	primaryModel: "claude-sonnet-4",
	messageCount: 3,
	tokensIn: 100,
	tokensOut: 50,
	cacheReads: 0,
	cacheWrites: 0,
	cost: 0.05,
	durationMs: 1000,
	runCost: 0.05,
	runTokens: 150,
	runDurationMs: 1000,
	grade: "clean",
	gradeLabel: "Clean",
	completed: true,
	isShared: true,
	shareUrl: "https://cloud.example/shared/abc",
	shareVisibility: "organization",
	createdAt: "2027-01-01T00:00:00Z",
	updatedAt: "2027-01-01T01:00:00Z",
}

describe("CloudHistoryList", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("shows unauthenticated state when signed out", () => {
		;(useExtensionSelector as ReturnType<typeof vi.fn>).mockImplementation((selector: any) =>
			selector({ cloudIsAuthenticated: false }),
		)

		render(<CloudHistoryList />)

		expect(screen.getByTestId("cloud-history-unauthenticated")).toBeInTheDocument()
		expect(vscode.postMessage).not.toHaveBeenCalled()
	})

	it("loads cloud tasks and wires open, copy share, unshare, and delete confirmation", () => {
		;(useExtensionSelector as ReturnType<typeof vi.fn>).mockImplementation((selector: any) =>
			selector({ cloudIsAuthenticated: true }),
		)

		render(<CloudHistoryList />)
		act(() => {
			vi.advanceTimersByTime(200)
		})

		expect(vscode.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "requestCloudTasks" }))

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "cloudTasks",
						cloudTasks: { tasks: [TASK], total: 1, limit: 25, offset: 0, hasMore: false },
					},
				}),
			)
		})

		expect(screen.getByText("Cloud task one")).toBeInTheDocument()

		fireEvent.click(screen.getByTestId("cloud-open-c-1"))
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "openCloudTask", taskId: "c-1" })

		fireEvent.click(screen.getByTestId("cloud-copy-share-c-1"))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "copyCloudShareUrl",
			taskId: "c-1",
			shareUrl: TASK.shareUrl,
		})

		fireEvent.click(screen.getByTestId("cloud-unshare-c-1"))
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "unshareCloudTask", taskId: "c-1" })

		fireEvent.click(screen.getByTestId("cloud-delete-c-1"))
		fireEvent.click(screen.getByTestId("cloud-delete-confirm"))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "deleteCloudTask",
			taskId: "c-1",
			includeSubtasks: true,
		})
	})

	it("ignores stale cloudTasks responses with outdated requestId", () => {
		;(useExtensionSelector as ReturnType<typeof vi.fn>).mockImplementation((selector: any) =>
			selector({ cloudIsAuthenticated: true, cloudUserInfo: { organizationId: "org-1" } }),
		)

		render(<CloudHistoryList />)
		act(() => {
			vi.advanceTimersByTime(200)
		})

		const firstCall = (vscode.postMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]
		fireEvent.change(screen.getByTestId("cloud-history-search-input"), { target: { value: "fresh" } })
		act(() => {
			vi.advanceTimersByTime(200)
		})
		const secondCall = (vscode.postMessage as ReturnType<typeof vi.fn>).mock.calls[1]?.[0]
		expect(secondCall.requestId).not.toBe(firstCall.requestId)

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "cloudTasks",
						requestId: secondCall.requestId,
						cloudTasks: { tasks: [TASK], total: 1, limit: 25, offset: 0, hasMore: false },
					},
				}),
			)
		})
		expect(screen.getByText("Cloud task one")).toBeInTheDocument()

		// Late response from the earlier request must not overwrite current state.
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "cloudTasks",
						requestId: firstCall.requestId,
						cloudTasks: { tasks: [], total: 0, limit: 25, offset: 0, hasMore: false },
					},
				}),
			)
		})
		expect(screen.getByText("Cloud task one")).toBeInTheDocument()
	})

	it("clears cloud state when organization changes", () => {
		let orgId = "org-1"
		;(useExtensionSelector as ReturnType<typeof vi.fn>).mockImplementation((selector: any) =>
			selector({ cloudIsAuthenticated: true, cloudUserInfo: { organizationId: orgId } }),
		)

		const { rerender } = render(<CloudHistoryList />)
		act(() => {
			vi.advanceTimersByTime(200)
		})
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "cloudTasks",
						cloudTasks: { tasks: [TASK], total: 1, limit: 25, offset: 0, hasMore: false },
					},
				}),
			)
		})
		expect(screen.getByText("Cloud task one")).toBeInTheDocument()

		orgId = "org-2"
		rerender(<CloudHistoryList />)
		expect(screen.queryByText("Cloud task one")).not.toBeInTheDocument()
	})

	it("disables handoff action while in flight and re-enables on result", () => {
		;(useExtensionSelector as ReturnType<typeof vi.fn>).mockImplementation((selector: any) =>
			selector({ cloudIsAuthenticated: true }),
		)

		render(<CloudHistoryList />)
		act(() => {
			vi.advanceTimersByTime(200)
		})
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "cloudTasks",
						cloudTasks: { tasks: [TASK], total: 1, limit: 25, offset: 0, hasMore: false },
					},
				}),
			)
		})

		const handoffBtn = screen.getByTestId("cloud-handoff-c-1")
		expect(handoffBtn).not.toBeDisabled()

		fireEvent.click(handoffBtn)
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "handoffCloudTask", taskId: "c-1" })
		expect(handoffBtn).toBeDisabled()

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "cloudTaskActionResult",
						cloudTaskActionResult: { action: "handoff", taskId: "c-1", success: true },
					},
				}),
			)
		})
		expect(handoffBtn).not.toBeDisabled()
		expect(screen.getByTestId("cloud-history-notice")).toHaveTextContent("history:cloud.handoffStarted")
	})
})
