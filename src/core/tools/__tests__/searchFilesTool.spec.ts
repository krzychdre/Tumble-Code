import * as path from "path"
import * as vscode from "vscode"

import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { SearchFilesTool } from "../SearchFilesTool"
import { regexSearchFiles } from "../../../services/ripgrep"

vi.mock("../../../services/ripgrep", () => ({
	regexSearchFiles: vi.fn(),
}))

const CWD = path.resolve(path.sep, "test", "workspace")
const OUTSIDE = path.resolve(path.sep, "elsewhere")

function makeTask() {
	return {
		cwd: CWD,
		consecutiveMistakeCount: 0,
		recordToolError: vi.fn(),
		didToolFailInCurrentTurn: false,
		sayAndCreateMissingParamError: vi.fn().mockResolvedValue("missing param"),
		rooIgnoreController: { validateAccess: () => true },
		ask: vi.fn().mockResolvedValue(undefined),
	} as unknown as Task
}

function makeCallbacks(approve = true) {
	return {
		askApproval: vi.fn().mockResolvedValue(approve),
		handleError: vi.fn(),
		pushToolResult: vi.fn(),
		toolCallId: "call-1",
	} as unknown as ToolCallbacks & Record<"askApproval" | "handleError" | "pushToolResult", ReturnType<typeof vi.fn>>
}

beforeEach(() => {
	vi.spyOn(vscode.workspace, "workspaceFolders", "get").mockReturnValue([{ uri: { fsPath: CWD } }] as any)
	vi.mocked(regexSearchFiles).mockReset()
	vi.mocked(regexSearchFiles).mockResolvedValue("Found 1 result.")
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe("SearchFilesTool approval ordering", () => {
	it("asks for approval before searching and never touches disk when rejected", async () => {
		const callbacks = makeCallbacks(false)

		await new SearchFilesTool().execute({ path: OUTSIDE, regex: "secret" }, makeTask(), callbacks)

		expect(callbacks.askApproval).toHaveBeenCalledTimes(1)
		const card = JSON.parse(callbacks.askApproval.mock.calls[0][1])
		expect(card.isOutsideWorkspace).toBe(true)
		expect(card.content).toBeUndefined()
		expect(regexSearchFiles).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
	})

	it("runs regexSearchFiles only after approval and pushes the result", async () => {
		const callbacks = makeCallbacks(true)

		await new SearchFilesTool().execute({ path: "src", regex: "TODO" }, makeTask(), callbacks)

		expect(callbacks.askApproval.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(regexSearchFiles).mock.invocationCallOrder[0],
		)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith("Found 1 result.")
	})
})
