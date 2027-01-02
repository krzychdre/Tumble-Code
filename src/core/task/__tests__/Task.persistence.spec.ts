// cd src && npx vitest run core/task/__tests__/Task.persistence.spec.ts

import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import type { GlobalState, ProviderSettings } from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import { Task } from "../Task"
import { ClineProvider } from "../../webview/ClineProvider"
import { ContextProxy } from "../../config/ContextProxy"

// ─── Hoisted mocks ───────────────────────────────────────────────────────────

const {
	mockSaveApiMessages,
	mockSaveTaskMessages,
	mockReadApiMessages,
	mockReadTaskMessages,
	mockTaskMetadata,
	mockPWaitFor,
	mockWriteFileAtomic,
	mockSafeWriteJson,
} = vi.hoisted(() => ({
	mockSaveApiMessages: vi.fn().mockResolvedValue(undefined),
	mockSaveTaskMessages: vi.fn().mockResolvedValue(undefined),
	mockReadApiMessages: vi.fn().mockResolvedValue([]),
	mockReadTaskMessages: vi.fn().mockResolvedValue([]),
	mockTaskMetadata: vi.fn().mockResolvedValue({
		historyItem: { id: "test-id", ts: Date.now(), task: "test" },
		tokenUsage: {
			totalTokensIn: 0,
			totalTokensOut: 0,
			totalCacheWrites: 0,
			totalCacheReads: 0,
			totalCost: 0,
			contextTokens: 0,
		},
	}),
	mockPWaitFor: vi.fn().mockResolvedValue(undefined),
	mockWriteFileAtomic: vi.fn().mockResolvedValue(undefined),
	mockSafeWriteJson: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@tumble-code/core/fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tumble-code/core/fs")>()
	return {
		...actual,
		writeFileAtomic: mockWriteFileAtomic,
		safeWriteJson: mockSafeWriteJson,
	}
})

// ─── Module mocks ────────────────────────────────────────────────────────────

vi.mock("delay", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

vi.mock("fs/promises", async (importOriginal) => {
	const actual = (await importOriginal()) as Record<string, any>
	return {
		...actual,
		mkdir: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
		readFile: vi.fn().mockResolvedValue("[]"),
		unlink: vi.fn().mockResolvedValue(undefined),
		rmdir: vi.fn().mockResolvedValue(undefined),
		default: {
			mkdir: vi.fn().mockResolvedValue(undefined),
			writeFile: vi.fn().mockResolvedValue(undefined),
			readFile: vi.fn().mockResolvedValue("[]"),
			unlink: vi.fn().mockResolvedValue(undefined),
			rmdir: vi.fn().mockResolvedValue(undefined),
		},
	}
})

vi.mock("p-wait-for", () => ({
	default: mockPWaitFor,
}))

vi.mock("../../task-persistence", () => {
	const mockTaskHistoryStoreInstance = {
		initialize: vi.fn().mockResolvedValue(undefined),
		dispose: vi.fn(),
		get: vi.fn(),
		getAll: vi.fn().mockReturnValue([]),
		upsert: vi.fn().mockResolvedValue(undefined),
		delete: vi.fn().mockResolvedValue(undefined),
		deleteMany: vi.fn().mockResolvedValue(undefined),
		reconcile: vi.fn().mockResolvedValue(undefined),
		onChange: vi.fn().mockReturnValue(() => {}),
		initialized: Promise.resolve(),
	}
	return {
		saveApiMessages: mockSaveApiMessages,
		saveTaskMessages: mockSaveTaskMessages,
		readApiMessages: mockReadApiMessages,
		readTaskMessages: mockReadTaskMessages,
		taskMetadata: mockTaskMetadata,
		TaskHistoryStore: Object.assign(
			vi.fn().mockImplementation(() => mockTaskHistoryStoreInstance),
			{
				// Shared-store factory used by ClineProvider constructor.
				acquire: vi.fn().mockResolvedValue({
					store: mockTaskHistoryStoreInstance,
					dispose: vi.fn(),
				}),
				resetSharedStoresForTests: vi.fn(),
				LEGACY_TASK_HISTORY_KEY: "taskHistory",
				LEGACY_MIGRATION_MARKER_KEY: "taskHistoryMigratedToFiles",
			},
		),
	}
})

vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	const mockEventEmitter = { event: vi.fn(), fire: vi.fn() }
	const mockTextDocument = { uri: { fsPath: "/mock/workspace/path/file.ts" } }
	const mockTextEditor = { document: mockTextDocument }
	const mockTab = { input: { uri: { fsPath: "/mock/workspace/path/file.ts" } } }
	const mockTabGroup = { tabs: [mockTab] }

	return {
		TabInputTextDiff: vi.fn(),
		CodeActionKind: {
			QuickFix: { value: "quickfix" },
			RefactorRewrite: { value: "refactor.rewrite" },
		},
		window: {
			createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			visibleTextEditors: [mockTextEditor],
			tabGroups: {
				all: [mockTabGroup],
				close: vi.fn(),
				onDidChangeTabs: vi.fn(() => ({ dispose: vi.fn() })),
			},
			showErrorMessage: vi.fn(),
		},
		workspace: {
			workspaceFolders: [
				{
					uri: { fsPath: "/mock/workspace/path" },
					name: "mock-workspace",
					index: 0,
				},
			],
			createFileSystemWatcher: vi.fn(() => ({
				onDidCreate: vi.fn(() => mockDisposable),
				onDidDelete: vi.fn(() => mockDisposable),
				onDidChange: vi.fn(() => mockDisposable),
				dispose: vi.fn(),
			})),
			fs: {
				stat: vi.fn().mockResolvedValue({ type: 1 }),
			},
			onDidSaveTextDocument: vi.fn(() => mockDisposable),
			getConfiguration: vi.fn(() => ({ get: (_key: string, defaultValue: unknown) => defaultValue })),
		},
		env: {
			uriScheme: "vscode",
			language: "en",
		},
		EventEmitter: vi.fn().mockImplementation(function () {
			return mockEventEmitter
		}),
		Disposable: {
			from: vi.fn(),
		},
		TabInputText: vi.fn(),
	}
})

vi.mock("../../mentions", () => ({
	parseMentions: vi.fn().mockImplementation((text) => {
		return Promise.resolve({ text: `processed: ${text}`, mode: undefined, contentBlocks: [] })
	}),
	openMention: vi.fn(),
	getLatestTerminalOutput: vi.fn(),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue("Mock file content"),
}))

vi.mock("../../environment/getEnvironmentDetails", () => ({
	getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}))

vi.mock("../../ignore/RooIgnoreController")

vi.mock("../../condense", async (importOriginal) => {
	const actual = (await importOriginal()) as Record<string, unknown>
	return {
		...actual,
		summarizeConversation: vi.fn().mockResolvedValue({
			messages: [{ role: "user", content: [{ type: "text", text: "continued" }], ts: Date.now() }],
			summary: "summary",
			cost: 0,
			newContextTokens: 1,
		}),
	}
})

vi.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vi
		.fn()
		.mockImplementation((globalStoragePath, taskId) => Promise.resolve(`${globalStoragePath}/tasks/${taskId}`)),
	getSettingsDirectoryPath: vi
		.fn()
		.mockImplementation((globalStoragePath) => Promise.resolve(`${globalStoragePath}/settings`)),
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockReturnValue(false),
}))

// ─── Test suite ──────────────────────────────────────────────────────────────

describe("Task persistence", () => {
	let mockProvider: ClineProvider & Record<string, any>
	let mockApiConfig: ProviderSettings
	let mockOutputChannel: vscode.OutputChannel
	let mockExtensionContext: vscode.ExtensionContext

	beforeEach(() => {
		vi.clearAllMocks()

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		const storageUri = { fsPath: path.join(os.tmpdir(), "test-storage") }

		mockExtensionContext = {
			globalState: {
				get: vi.fn().mockImplementation((_key: keyof GlobalState) => undefined),
				update: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				keys: vi.fn().mockReturnValue([]),
			},
			globalStorageUri: storageUri,
			workspaceState: {
				get: vi.fn().mockImplementation((_key) => undefined),
				update: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn().mockImplementation((_key) => Promise.resolve(undefined)),
				store: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
				delete: vi.fn().mockImplementation((_key) => Promise.resolve()),
			},
			extensionUri: { fsPath: "/mock/extension/path" },
			extension: { packageJSON: { version: "1.0.0" } },
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = {
			appendLine: vi.fn(),
			append: vi.fn(),
			clear: vi.fn(),
			show: vi.fn(),
			hide: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		mockProvider = new ClineProvider(
			mockExtensionContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockExtensionContext),
		) as ClineProvider & Record<string, any>

		mockApiConfig = {
			apiProvider: "anthropic",
			apiModelId: "claude-3-5-sonnet-20241022",
			apiKey: "test-api-key",
		}

		mockProvider.postMessageToWebview = vi.fn().mockResolvedValue(undefined)
		mockProvider.postStateToWebview = vi.fn().mockResolvedValue(undefined)
		mockProvider.postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined)
		mockProvider.updateTaskHistory = vi.fn().mockResolvedValue(undefined)
		// Clear any initialization writes (e.g. CustomModesManager creating custom_modes.yaml).
		mockWriteFileAtomic.mockClear()
	})

	const newTask = () =>
		new Task({ provider: mockProvider, apiConfiguration: mockApiConfig, task: "test task", startTask: false })

	describe("retrySaveApiConversationHistory", () => {
		it("snapshots the history synchronously via JSON.stringify so later mutations do not alter the write", async () => {
			mockWriteFileAtomic.mockResolvedValueOnce(undefined)
			const task = newTask()
			task.apiConversationHistory.push({ role: "user", content: [{ type: "text", text: "snapshot test" }] })

			expect(await task.retrySaveApiConversationHistory()).toBe(true)

			const apiCall = mockWriteFileAtomic.mock.calls.find((args) =>
				String(args[0]).endsWith("api_conversation_history.json"),
			)
			expect(apiCall).toBeDefined()
			expect(JSON.parse(apiCall![1] as string)).toEqual(task.apiConversationHistory)
		})

		it.each([
			{ failures: 1, saved: true, attempts: 2 },
			{ failures: 3, saved: false, attempts: 3 },
		])(
			"after $failures failed writes: saved $saved in $attempts attempts",
			async ({ failures, saved, attempts }) => {
				vi.useFakeTimers()
				try {
					const task = newTask()
					let apiCalls = 0
					mockWriteFileAtomic.mockImplementation(async (filePath: string) => {
						if (filePath.endsWith("api_conversation_history.json")) {
							apiCalls++
							if (apiCalls <= failures) {
								throw new Error(`fail ${apiCalls}`)
							}
						}
					})

					const pending = task.retrySaveApiConversationHistory()
					await vi.runAllTimersAsync()

					expect(await pending).toBe(saved)
					expect(apiCalls).toBe(attempts)
				} finally {
					mockWriteFileAtomic.mockReset()
					mockWriteFileAtomic.mockResolvedValue(undefined)
					vi.useRealTimers()
				}
			},
		)
	})

	describe("saveClineMessages", () => {
		it("snapshots the messages synchronously via JSON.stringify", async () => {
			mockWriteFileAtomic.mockResolvedValueOnce(undefined)
			const task = newTask()
			task.clineMessages.push({ type: "say", say: "text", text: "snapshot test", ts: Date.now() })

			expect(await task.history.saveClineMessages()).toBe(true)

			const uiCall = mockWriteFileAtomic.mock.calls.find((args) => String(args[0]).endsWith("ui_messages.json"))
			expect(uiCall).toBeDefined()
			expect(JSON.parse(uiCall![1] as string)).toEqual(task.clineMessages)
		})

		it("returns false when the write fails", async () => {
			mockWriteFileAtomic.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith("ui_messages.json")) {
					throw new Error("write error")
				}
			})

			expect(await newTask().history.saveClineMessages()).toBe(false)
			mockWriteFileAtomic.mockReset()
			mockWriteFileAtomic.mockResolvedValue(undefined)
		})
	})

	it("keeps the pending tool results when flushing them fails to save", async () => {
		mockWriteFileAtomic.mockImplementation(async (filePath: string) => {
			if (filePath.endsWith("api_conversation_history.json")) {
				throw new Error("disk full")
			}
		})
		const task = newTask()
		task.assistantMessageSavedToHistory = true
		const pending = { type: "tool_result" as const, tool_use_id: "tool-fail", content: "kept" }
		task.userMessageContent = [pending]

		expect(await task.flushPendingToolResultsToHistory()).toBe(false)
		expect(task.userMessageContent).toEqual([pending])
		mockWriteFileAtomic.mockReset()
		mockWriteFileAtomic.mockResolvedValue(undefined)
	})
})
