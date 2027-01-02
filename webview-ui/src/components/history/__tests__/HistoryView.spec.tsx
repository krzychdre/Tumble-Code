import { render, screen, fireEvent } from "@/utils/test-utils"

import { useExtensionState, useExtensionSelector } from "@src/context/ExtensionStateContext"

import HistoryView from "../HistoryView"

const virtuosoPropsCalls: any[] = []
vi.mock("react-virtuoso", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react-virtuoso")>()
	return {
		...actual,
		Virtuoso: (props: any) => {
			virtuosoPropsCalls.push(props)
			return <actual.Virtuoso {...props} />
		},
	}
})

vi.mock("@src/context/ExtensionStateContext")
vi.mock("@src/utils/vscode")

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
	}),
}))

const mockTaskHistory = [
	{
		id: "1",
		task: "Test task 1",
		ts: Date.now(),
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.002,
		workspace: "/test/workspace",
	},
	{
		id: "2",
		task: "Test task 2",
		ts: Date.now() + 1000,
		tokensIn: 200,
		tokensOut: 100,
		totalCost: 0.003,
		workspace: "/test/workspace",
	},
]

describe("HistoryView", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
			taskHistory: mockTaskHistory,
			cwd: "/test/workspace",
		})
		;(useExtensionSelector as ReturnType<typeof vi.fn>).mockImplementation((selector: any) =>
			selector({
				taskHistory: mockTaskHistory,
				cwd: "/test/workspace",
			}),
		)
	})

	it("renders the history interface", () => {
		const onDone = vi.fn()
		render(<HistoryView onDone={onDone} />)

		// Check for main UI elements
		expect(screen.getByText("history:history")).toBeInTheDocument()
		expect(screen.getByText("history:done")).toBeInTheDocument()
		expect(screen.getByPlaceholderText("history:searchPlaceholder")).toBeInTheDocument()
	})

	it("calls onDone when done button is clicked", () => {
		const onDone = vi.fn()
		render(<HistoryView onDone={onDone} />)

		const doneButton = screen.getByText("history:done")
		fireEvent.click(doneButton)

		expect(onDone).toHaveBeenCalled()
	})

	it("keeps a stable Virtuoso components object and List identity across re-renders", () => {
		virtuosoPropsCalls.length = 0
		render(<HistoryView onDone={vi.fn()} />)

		expect(virtuosoPropsCalls.length).toBeGreaterThanOrEqual(1)
		const firstComponents = virtuosoPropsCalls[0].components

		// Toggle selection mode to trigger a re-render.
		fireEvent.click(screen.getByTestId("toggle-selection-mode-button"))

		expect(virtuosoPropsCalls.length).toBeGreaterThanOrEqual(2)
		const latestComponents = virtuosoPropsCalls.at(-1).components
		expect(latestComponents).toBe(firstComponents)
		expect(latestComponents.List).toBe(firstComponents.List)
	})
})
