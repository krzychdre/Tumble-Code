import type { Mock } from "vitest"
import * as path from "path"

import type { MockedFunction } from "vitest"

import { fileExistsAtPath, createDirectoriesForFile } from "../../../utils/fs"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"
import { getReadablePath } from "../../../utils/path"
import { everyLineHasLineNumbers, stripLineNumbers } from "../../../integrations/misc/extract-text"
import { ToolUse, ToolResponse } from "../../../shared/tools"
import { writeToFileTool } from "../WriteToFileTool"

vi.mock("path", async () => {
	const originalPath = await vi.importActual("path")
	return {
		...originalPath,
		resolve: vi.fn().mockImplementation((...args) => {
			// On Windows, use backslashes; on Unix, use forward slashes
			const separator = process.platform === "win32" ? "\\" : "/"
			return args.join(separator)
		}),
	}
})

// write_to_file reads an existing file's original content before the diff view opens.
vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockResolvedValue("original content"),
	},
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(false),
	createDirectoriesForFile: vi.fn().mockResolvedValue([]),
}))

vi.mock("../../prompts/responses", () => ({
	formatResponse: {
		toolError: vi.fn((msg) => `Error: ${msg}`),
		rooIgnoreError: vi.fn((path) => `Access denied: ${path}`),
		createPrettyPatch: vi.fn(() => "mock-diff"),
	},
}))

vi.mock("../../../utils/pathUtils", () => ({
	isPathOutsideWorkspace: vi.fn().mockReturnValue(false),
}))

vi.mock("../../../utils/path", () => ({
	getReadablePath: vi.fn().mockReturnValue("test/path.txt"),
}))

vi.mock("../../plan-review/planReviewPause", () => ({
	pauseForPlanReviewIfNeeded: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	everyLineHasLineNumbers: vi.fn().mockReturnValue(false),
	stripLineNumbers: vi.fn().mockImplementation((content) => content),
	addLineNumbers: vi.fn().mockImplementation((content: string) =>
		content
			.split("\n")
			.map((line: string, i: number) => `${i + 1} | ${line}`)
			.join("\n"),
	),
}))

vi.mock("vscode", () => ({
	window: {
		showWarningMessage: vi.fn().mockResolvedValue(undefined),
	},
	env: {
		openExternal: vi.fn(),
	},
	Uri: {
		parse: vi.fn(),
	},
}))

vi.mock("../../ignore/RooIgnoreController", () => ({
	RooIgnoreController: class {
		initialize() {
			return Promise.resolve()
		}
		validateAccess() {
			return true
		}
	},
}))

describe("writeToFileTool", () => {
	// Test data
	const testFilePath = "test/file.txt"
	const absoluteFilePath = process.platform === "win32" ? "C:\\test\\file.txt" : "/test/file.txt"
	const testContent = "Line 1\nLine 2\nLine 3"
	const testContentWithMarkdown = "```javascript\nLine 1\nLine 2\n```"

	// Mocked functions with correct types
	const mockedFileExistsAtPath = fileExistsAtPath as MockedFunction<typeof fileExistsAtPath>
	const mockedCreateDirectoriesForFile = createDirectoriesForFile as MockedFunction<typeof createDirectoriesForFile>
	const mockedIsPathOutsideWorkspace = isPathOutsideWorkspace as MockedFunction<typeof isPathOutsideWorkspace>
	const mockedGetReadablePath = getReadablePath as MockedFunction<typeof getReadablePath>
	const mockedEveryLineHasLineNumbers = everyLineHasLineNumbers as MockedFunction<typeof everyLineHasLineNumbers>
	const mockedStripLineNumbers = stripLineNumbers as MockedFunction<typeof stripLineNumbers>
	const mockedPathResolve = path.resolve as MockedFunction<typeof path.resolve>

	const mockCline: any = {}
	let mockAskApproval: Mock
	let mockHandleError: Mock
	let mockPushToolResult: Mock
	let toolResult: ToolResponse | undefined

	beforeEach(() => {
		vi.clearAllMocks()
		writeToFileTool.resetPartialState(mockCline)

		mockedPathResolve.mockReturnValue(absoluteFilePath)
		mockedFileExistsAtPath.mockResolvedValue(false)
		mockedIsPathOutsideWorkspace.mockReturnValue(false)
		mockedGetReadablePath.mockReturnValue("test/path.txt")
		mockedEveryLineHasLineNumbers.mockReturnValue(false)
		mockedStripLineNumbers.mockImplementation((content) => content)

		mockCline.cwd = "/"
		mockCline.consecutiveMistakeCount = 0
		mockCline.didEditFile = false
		mockCline.providerRef = {
			deref: vi.fn().mockReturnValue({
				getState: vi.fn().mockResolvedValue({
					diagnosticsEnabled: true,
					writeDelayMs: 1000,
				}),
			}),
		}
		mockCline.rooIgnoreController = {
			validateAccess: vi.fn().mockReturnValue(true),
		}
		let session: { relPath: string; editType: "create" | "modify" } | undefined
		mockCline.diffViewProvider = {
			lastSavedRelPath: testFilePath,
			userEdits: undefined,
			newProblemsMessage: "",
			isEditing: false,
			originalContent: "",
			// A minimal diff session: open() records the create/modify decision
			// for its path, editTypeOf() answers it back, reset() forgets it.
			open: vi.fn(async (relPath: string, editType: "create" | "modify") => {
				session = { relPath, editType }
			}),
			editTypeOf: vi.fn((relPath: string) => (session?.relPath === relPath ? session.editType : undefined)),
			update: vi.fn().mockResolvedValue(undefined),
			reset: vi.fn(async () => {
				session = undefined
			}),
			revertChanges: vi.fn().mockResolvedValue(undefined),
			saveChanges: vi.fn().mockResolvedValue({
				newProblemsMessage: "",
				userEdits: null,
				finalContent: "final content",
			}),
			scrollToFirstDiff: vi.fn(),
			updateDiagnosticSettings: vi.fn(),
		}
		mockCline.api = {
			getModel: vi.fn().mockReturnValue({ id: "claude-3" }),
		}
		mockCline.fileContextTracker = {
			trackFileContext: vi.fn().mockResolvedValue(undefined),
		}
		mockCline.say = vi.fn().mockResolvedValue(undefined)
		mockCline.ask = vi.fn().mockResolvedValue(undefined)
		mockCline.recordToolError = vi.fn()
		mockCline.sayAndCreateMissingParamError = vi.fn().mockResolvedValue("Missing param error")
		mockCline.processQueuedMessages = vi.fn()

		mockAskApproval = vi.fn().mockResolvedValue(true)
		mockHandleError = vi.fn().mockResolvedValue(undefined)

		toolResult = undefined
	})

	/**
	 * Helper function to execute the write file tool with different parameters
	 */
	async function executeWriteFileTool(
		params: Partial<ToolUse["params"]> = {},
		options: {
			fileExists?: boolean
			isPartial?: boolean
			accessAllowed?: boolean
		} = {},
	): Promise<ToolResponse | undefined> {
		// Configure mocks based on test scenario
		const fileExists = options.fileExists ?? false
		const isPartial = options.isPartial ?? false
		const accessAllowed = options.accessAllowed ?? true

		mockedFileExistsAtPath.mockResolvedValue(fileExists)
		mockCline.rooIgnoreController.validateAccess.mockReturnValue(accessAllowed)

		// Create a tool use object
		const toolUse: ToolUse = {
			type: "tool_use",
			name: "write_to_file",
			params: {
				path: testFilePath,
				content: testContent,
				...params,
			},
			nativeArgs: {
				path: ("path" in params ? params.path : testFilePath) as any,
				content: ("content" in params ? params.content : testContent) as any,
			},
			partial: isPartial,
		}

		mockPushToolResult = vi.fn((result: ToolResponse) => {
			toolResult = result
		})

		await writeToFileTool.handle(mockCline, toolUse as ToolUse<"write_to_file">, {
			askApproval: mockAskApproval,
			handleError: mockHandleError,
			pushToolResult: mockPushToolResult,
		})

		return toolResult
	}

	describe("settings reads while the call streams (CORE-R7 step 3)", () => {
		it("reads the settings once per streamed call instead of once per chunk", async () => {
			const getState = mockCline.providerRef.deref().getState

			for (let chunk = 0; chunk < 5; chunk++) {
				await executeWriteFileTool({}, { isPartial: true })
			}

			// The first chunk only records the path; the next four reached the read (4 before).
			expect(getState).toHaveBeenCalledTimes(1)
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledTimes(4)
		})

		it("reads them again for the next call", async () => {
			const getState = mockCline.providerRef.deref().getState
			await executeWriteFileTool({}, { isPartial: true })
			await executeWriteFileTool({}, { isPartial: true })
			writeToFileTool.resetPartialState(mockCline)

			await executeWriteFileTool({}, { isPartial: true })
			await executeWriteFileTool({}, { isPartial: true })

			expect(getState).toHaveBeenCalledTimes(2)
		})
	})

	describe("access control", () => {
		it("validates and allows access when rooIgnoreController permits", async () => {
			await executeWriteFileTool({}, { accessAllowed: true })

			expect(mockCline.rooIgnoreController.validateAccess).toHaveBeenCalledWith(testFilePath)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath, "create")
		})
	})

	describe("file existence detection", () => {
		it.skipIf(process.platform === "win32")("detects existing file and sets editType to modify", async () => {
			await executeWriteFileTool({}, { fileExists: true })

			expect(mockedFileExistsAtPath).toHaveBeenCalledWith(absoluteFilePath)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath, "modify")
		})

		it.skipIf(process.platform === "win32")("detects new file and sets editType to create", async () => {
			await executeWriteFileTool({}, { fileExists: false })

			expect(mockedFileExistsAtPath).toHaveBeenCalledWith(absoluteFilePath)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath, "create")
		})

		it("uses the open diff session's editType without filesystem check", async () => {
			mockCline.diffViewProvider.editTypeOf.mockReturnValue("modify")

			await executeWriteFileTool({})

			expect(mockedFileExistsAtPath).not.toHaveBeenCalled()
		})
	})

	describe("directory creation for new files", () => {
		it.skipIf(process.platform === "win32")(
			"creates parent directories early when file does not exist (execute)",
			async () => {
				await executeWriteFileTool({}, { fileExists: false })

				expect(mockedCreateDirectoriesForFile).toHaveBeenCalledWith(absoluteFilePath)
			},
		)

		it.skipIf(process.platform === "win32")(
			"does not create parent directories prematurely during partial streaming",
			async () => {
				// First call - path not yet stabilized
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()

				// Second call with same path - still deferred until execute() approval flow
				await executeWriteFileTool({}, { fileExists: false, isPartial: true })
				expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
			},
		)

		it("does not create directories when file exists", async () => {
			await executeWriteFileTool({}, { fileExists: true })

			expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
		})

		it("does not create directories when the open diff session modifies the file", async () => {
			mockCline.diffViewProvider.editTypeOf.mockReturnValue("modify")

			await executeWriteFileTool({})

			expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
		})

		it.skipIf(process.platform === "win32")(
			"creates directories when the open diff session creates the file",
			async () => {
				mockCline.diffViewProvider.editTypeOf.mockReturnValue("create")

				await executeWriteFileTool({})

				expect(mockedCreateDirectoriesForFile).toHaveBeenCalledWith(absoluteFilePath)
			},
		)
	})

	describe("content preprocessing", () => {
		it("removes markdown code block markers from content", async () => {
			await executeWriteFileTool({ content: testContentWithMarkdown })

			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith("Line 1\nLine 2", true)
		})

		it("does not strip fences from .md/.mdx files or single-sided fences", async () => {
			await executeWriteFileTool({ path: "README.md", content: testContentWithMarkdown })
			expect(mockCline.diffViewProvider.update).toHaveBeenLastCalledWith(testContentWithMarkdown, true)

			await executeWriteFileTool({ path: "notes.mdx", content: testContentWithMarkdown })
			expect(mockCline.diffViewProvider.update).toHaveBeenLastCalledWith(testContentWithMarkdown, true)

			const onlyOpening = "```js\nconst a = 1"
			await executeWriteFileTool({ path: "file.txt", content: onlyOpening })
			expect(mockCline.diffViewProvider.update).toHaveBeenLastCalledWith(onlyOpening, true)

			const onlyClosing = "const a = 1\n```"
			await executeWriteFileTool({ path: "file.txt", content: onlyClosing })
			expect(mockCline.diffViewProvider.update).toHaveBeenLastCalledWith(onlyClosing, true)
		})

		it("does not create directories for a rejected direct write outside the workspace", async () => {
			mockedIsPathOutsideWorkspace.mockReturnValue(true)
			mockAskApproval.mockResolvedValue(false)
			mockCline.providerRef.deref.mockReturnValue({
				getState: vi.fn().mockResolvedValue({
					diagnosticsEnabled: true,
					writeDelayMs: 1000,
					preventFocusDisruption: true,
				}),
			})

			await executeWriteFileTool({ path: "/outside/dir/file.txt" }, { fileExists: false })

			expect(mockedCreateDirectoriesForFile).not.toHaveBeenCalled()
		})

		it("passes through empty content unchanged", async () => {
			await executeWriteFileTool({ content: "" })

			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith("", true)
		})

		// Native tool calls deliver the content as JSON, verbatim. Task 01a1160c
		// (GLM-5.3) wrote this decoder into a .py file and got a syntax error on
		// disk because the entities were decoded before the write.
		it("writes HTML entities verbatim for a non-Claude model", async () => {
			mockCline.api.getModel.mockReturnValue({ id: "glm-5.3" })
			const content =
				'for a, b in (("&gt;", ">"), ("&lt;", "<"), ("&quot;", \'"\'), ("&amp;", "&")):\n    s = s.replace(a, b)'

			await executeWriteFileTool({ content })

			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith(content, true)
		})

		it("keeps an XML attribute value with &quot; verbatim", async () => {
			mockCline.api.getModel.mockReturnValue({ id: "glm-5.3" })
			const content = "<calculation formula='[Order Date] &amp; &quot;Day&quot;' value='&quot;Day&quot;' />"

			await executeWriteFileTool({ content }, { fileExists: true })

			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith(content, true)
		})

		it("strips line numbers from numbered content", async () => {
			const contentWithLineNumbers = "1 | line one\n2 | line two"
			mockedEveryLineHasLineNumbers.mockReturnValue(true)
			mockedStripLineNumbers.mockReturnValue("line one\nline two")

			await executeWriteFileTool({ content: contentWithLineNumbers })

			expect(mockedEveryLineHasLineNumbers).toHaveBeenCalledWith(contentWithLineNumbers)
			expect(mockedStripLineNumbers).toHaveBeenCalledWith(contentWithLineNumbers)
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith("line one\nline two", true)
		})
	})

	describe("file operations", () => {
		it("successfully creates new files with full workflow", async () => {
			await executeWriteFileTool({}, { fileExists: false })

			expect(mockCline.consecutiveMistakeCount).toBe(0)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath, "create")
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith(testContent, true)
			expect(mockAskApproval).toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveChanges).toHaveBeenCalled()
			expect(mockCline.fileContextTracker.trackFileContext).toHaveBeenCalledWith(testFilePath, "roo_edited")
			expect(mockCline.didEditFile).toBe(true)
		})

		it("processes files outside workspace boundary", async () => {
			mockedIsPathOutsideWorkspace.mockReturnValue(true)

			await executeWriteFileTool({})

			expect(mockedIsPathOutsideWorkspace).toHaveBeenCalled()
		})

		it("processes files with large content", async () => {
			const largeContent = "Line\n".repeat(10000)
			await executeWriteFileTool({ content: largeContent })

			// Should process normally without issues
			expect(mockCline.consecutiveMistakeCount).toBe(0)
		})
	})

	describe("partial block handling", () => {
		it("returns early when path is missing in partial block", async () => {
			await executeWriteFileTool({ path: undefined }, { isPartial: true })

			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("returns early when content is undefined in partial block", async () => {
			await executeWriteFileTool({ content: undefined }, { isPartial: true })

			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("streams content updates during partial execution after path stabilizes", async () => {
			// First call - path not yet stabilized, early return (no file operations)
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockCline.ask).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()

			// Second call with same path - path is now stabilized, file operations proceed
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockCline.ask).toHaveBeenCalled()
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath, "create")
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith(testContent, false)
		})
	})

	describe("partial access control (TL-6)", () => {
		it("does not open diff editor when rooIgnoreController denies access", async () => {
			// First call - path not yet stabilized
			await executeWriteFileTool({}, { isPartial: true, accessAllowed: false })

			// Second call with same path - path is now stabilized, but access denied
			await executeWriteFileTool({}, { isPartial: true, accessAllowed: false })

			expect(mockCline.rooIgnoreController.validateAccess).toHaveBeenCalledWith(testFilePath)
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("does not open diff editor when path is outside workspace", async () => {
			mockedIsPathOutsideWorkspace.mockReturnValue(true)

			// First call - path not yet stabilized
			await executeWriteFileTool({}, { isPartial: true })

			// Second call with same path - path is now stabilized, but outside workspace
			await executeWriteFileTool({}, { isPartial: true })

			expect(mockedIsPathOutsideWorkspace).toHaveBeenCalled()
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})

		it("does open diff editor for valid inside-workspace path with access allowed", async () => {
			// First call - path not yet stabilized
			await executeWriteFileTool({}, { isPartial: true, accessAllowed: true })

			// Second call with same path - path is now stabilized, access allowed, inside workspace
			await executeWriteFileTool({}, { isPartial: true, accessAllowed: true })

			expect(mockCline.rooIgnoreController.validateAccess).toHaveBeenCalledWith(testFilePath)
			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(testFilePath, "create")
		})

		it("does not re-validate on repeated partial chunks for the same rejected path", async () => {
			// First call - path not yet stabilized
			await executeWriteFileTool({}, { isPartial: true, accessAllowed: false })

			// Second call - path stabilized, access denied (first validation)
			await executeWriteFileTool({}, { isPartial: true, accessAllowed: false })

			const firstCallCount = mockCline.rooIgnoreController.validateAccess.mock.calls.length

			// Third call - same path, should skip re-validation
			await executeWriteFileTool({}, { isPartial: true, accessAllowed: false })

			const secondCallCount = mockCline.rooIgnoreController.validateAccess.mock.calls.length
			expect(secondCallCount).toBe(firstCallCount)
			expect(mockCline.diffViewProvider.open).not.toHaveBeenCalled()
		})
	})

	describe("user interaction", () => {
		it("reverts changes when user rejects approval", async () => {
			mockAskApproval.mockResolvedValue(false)

			await executeWriteFileTool({})

			expect(mockCline.diffViewProvider.revertChanges).toHaveBeenCalled()
			expect(mockCline.diffViewProvider.saveChanges).not.toHaveBeenCalled()
		})

		it("reports user edits with diff feedback", async () => {
			const userEditsValue = "- old line\n+ new line"
			mockCline.diffViewProvider.saveChanges.mockResolvedValue({
				newProblemsMessage: " with warnings",
				userEdits: userEditsValue,
				finalContent: "modified content",
			})
			// Set the userEdits property on the diffViewProvider mock to simulate user edits
			mockCline.diffViewProvider.userEdits = userEditsValue

			await executeWriteFileTool({}, { fileExists: true })

			expect(mockCline.say).toHaveBeenCalledWith(
				"user_feedback_diff",
				expect.stringContaining("editedExistingFile"),
			)
		})
	})

	describe("weak-model param coercion", () => {
		it("produces a missing-param error when path is a number, not a string", async () => {
			await executeWriteFileTool({ path: 42 as any })

			// Should NOT throw a raw TypeError from path.resolve; should produce
			// a clear missing-param tool error and reset.
			expect(mockHandleError).not.toHaveBeenCalled()
			expect(mockCline.sayAndCreateMissingParamError).toHaveBeenCalledWith("write_to_file", "path")
			expect(mockCline.recordToolError).toHaveBeenCalledWith("write_to_file")
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
		})

		it("coerces null content to empty string without throwing", async () => {
			await executeWriteFileTool({ content: null as any })

			// null content should be coerced to "", not trigger a raw TypeError.
			expect(mockHandleError).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.update).toHaveBeenCalledWith("", true)
		})
	})

	describe("error handling", () => {
		it("handles general file operation errors", async () => {
			mockCline.diffViewProvider.open.mockRejectedValue(new Error("General error"))

			await executeWriteFileTool({})

			expect(mockHandleError).toHaveBeenCalledWith("writing file", expect.any(Error), "write_to_file")
			expect(mockCline.diffViewProvider.reset).toHaveBeenCalled()
		})

		it("handles partial streaming errors after path stabilizes", async () => {
			mockCline.diffViewProvider.open.mockRejectedValue(new Error("Open failed"))

			// First call - path not yet stabilized, no error yet
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockHandleError).not.toHaveBeenCalled()

			// Second call with same path - path is now stabilized, error occurs
			await executeWriteFileTool({}, { isPartial: true })
			expect(mockHandleError).toHaveBeenCalledWith(
				"handling partial write_to_file",
				expect.any(Error),
				"write_to_file",
			)
		})
	})

	describe("create/modify decision from the partial phase (TL-2)", () => {
		it.skipIf(process.platform === "win32")(
			"re-checks file existence when final path differs from partial-phase path",
			async () => {
				const partialPath = "existing/file.txt"
				const finalPath = "new/file.txt"
				const finalAbs = "/new/file.txt"

				// Use join-based path.resolve so different relPaths produce different absolute paths
				mockedPathResolve.mockImplementation((...args: string[]) => args.join("/"))

				// Phase 1: handlePartial with path A (existing file)
				// First call - path not yet stabilized
				await executeWriteFileTool({ path: partialPath }, { fileExists: true, isPartial: true })
				// Second call - path stabilized, fileExists=true, diff view opened for partialPath as "modify"
				await executeWriteFileTool({ path: partialPath }, { fileExists: true, isPartial: true })

				expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(partialPath, "modify")

				// Phase 2: execute with path B (non-existent file)
				await executeWriteFileTool({ path: finalPath }, { fileExists: false })

				// Post-fix: fileExistsAtPath should have been called for the final absolute path
				expect(mockedFileExistsAtPath).toHaveBeenCalledWith(finalAbs)
				// editType should be corrected to "create"
				expect(mockCline.diffViewProvider.open).toHaveBeenLastCalledWith(finalPath, "create")
			},
		)

		it("does not re-check file existence when partial and final paths match (fast path)", async () => {
			const samePath = "test/file.txt"

			// Phase 1: handlePartial with path A
			await executeWriteFileTool({ path: samePath }, { fileExists: true, isPartial: true })
			await executeWriteFileTool({ path: samePath }, { fileExists: true, isPartial: true })

			expect(mockCline.diffViewProvider.open).toHaveBeenCalledWith(samePath, "modify")

			// Clear mock call history to track execute-phase calls only
			mockedFileExistsAtPath.mockClear()

			// Phase 2: execute with same path, fast path, no redundant re-check
			await executeWriteFileTool({ path: samePath }, { fileExists: true })

			// Fast path: fileExistsAtPath should NOT be called (the open session for this path answers)
			expect(mockedFileExistsAtPath).not.toHaveBeenCalled()
			expect(mockCline.diffViewProvider.open).toHaveBeenLastCalledWith(samePath, "modify")
		})
	})
})
