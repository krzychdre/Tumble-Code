// pnpm --filter tumble-code test core/webview/__tests__/webviewMessageHandler.spec.ts

import type { Mock } from "vitest"

// Mock dependencies - must come before imports
vi.mock("../../../api/providers/fetchers/modelCache")

// The stored sign-in is the credentials source; the rest of the module stays real.
vi.mock("../../../integrations/openai-codex/oauth", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../integrations/openai-codex/oauth")>()),
	openAiCodexOAuthManager: { getAccessToken: vi.fn() },
}))

vi.mock("../../../services/command/built-in-commands", () => ({
	getBuiltInCommands: vi.fn(),
}))

vi.mock("@anthropic-ai/vertex-sdk", () => ({
	AnthropicVertex: vi.fn(),
}))

vi.mock("google-auth-library", () => ({
	GoogleAuth: vi.fn(),
}))

vi.mock("ollama", () => ({
	Ollama: vi.fn(),
}))

// Mock the diagnosticsHandler module
vi.mock("../diagnosticsHandler", () => ({
	generateErrorDiagnostics: vi.fn().mockResolvedValue({ success: true, filePath: "/tmp/diagnostics.json" }),
}))

import type { ModelRecord } from "@tumble-code/types"

import { webviewMessageHandler } from "../webviewMessageHandler"
import { defaultModeSlug } from "../../../shared/modes"
import type { ClineProvider } from "../ClineProvider"
import { getModels } from "../../../api/providers/fetchers/modelCache"
import { getBuiltInCommands } from "../../../services/command/built-in-commands"
const { openAiCodexOAuthManager } = await import("../../../integrations/openai-codex/oauth")

const mockGetModels = getModels as Mock<typeof getModels>
const mockGetCommands = vi.mocked(getBuiltInCommands)
const mockGetAccessToken = vi.mocked(openAiCodexOAuthManager.getAccessToken)

// Mock ClineProvider
const mockClineProvider = {
	getState: vi.fn(),
	postMessageToWebview: vi.fn(),
	customModesManager: {
		getCustomModes: vi.fn(),
		deleteCustomMode: vi.fn(),
	},
	handleModeSwitch: vi.fn().mockResolvedValue(undefined),
	context: {
		extensionPath: "/mock/extension/path",
		globalStorageUri: { fsPath: "/mock/global/storage" },
	},
	contextProxy: {
		context: {
			extensionPath: "/mock/extension/path",
			globalStorageUri: { fsPath: "/mock/global/storage" },
		},
		setValue: vi.fn(),
		getValue: vi.fn(),
	},
	postStateToWebview: vi.fn(),
	postStateToWebviewWithoutClineMessages: vi.fn(),
	getCurrentTask: vi.fn(),
	getTaskWithId: vi.fn(),
	createTaskWithHistoryItem: vi.fn(),
	getSkillsManager: vi.fn(),
	cwd: "/mock/workspace",
} as unknown as ClineProvider

vi.mock("vscode", () => {
	const showInformationMessage = vi.fn()
	const showErrorMessage = vi.fn()
	const openTextDocument = vi.fn().mockResolvedValue({})
	const showTextDocument = vi.fn().mockResolvedValue(undefined)

	return {
		window: {
			showInformationMessage,
			showErrorMessage,
			showTextDocument,
		},
		workspace: {
			workspaceFolders: [{ uri: { fsPath: "/mock/workspace" } }],
			openTextDocument,
			getConfiguration: vi.fn(() => ({ get: vi.fn() })),
		},
		commands: {
			executeCommand: vi.fn().mockResolvedValue(undefined),
		},
	}
})

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string, args?: Record<string, any>) => {
		// For the delete confirmation with rules, we need to return the interpolated string
		if (key === "common:confirmation.delete_custom_mode_with_rules" && args) {
			return `Are you sure you want to delete this ${args.scope} mode?\n\nThis will also delete the associated rules folder at:\n${args.rulesFolderPath}`
		}
		// Return the translated value for "Yes"
		if (key === "common:answers.yes") {
			return "Yes"
		}
		// Return the translated value for "Cancel"
		if (key === "common:answers.cancel") {
			return "Cancel"
		}
		return key
	}),
}))

vi.mock("fs/promises", () => {
	const mockRm = vi.fn().mockResolvedValue(undefined)
	const mockMkdir = vi.fn().mockResolvedValue(undefined)
	const mockReadFile = vi.fn().mockResolvedValue("[]")
	const mockWriteFile = vi.fn().mockResolvedValue(undefined)

	return {
		default: {
			rm: mockRm,
			mkdir: mockMkdir,
			readFile: mockReadFile,
			writeFile: mockWriteFile,
		},
		rm: mockRm,
		mkdir: mockMkdir,
		readFile: mockReadFile,
		writeFile: mockWriteFile,
	}
})

import * as vscode from "vscode"
import * as fs from "fs/promises"
import * as path from "path"
import * as fsUtils from "../../../utils/fs"
import { getWorkspacePath } from "../../../utils/path"
import { ensureSettingsDirectoryExists } from "../../../utils/globalContext"
import { generateErrorDiagnostics } from "../diagnosticsHandler"
import type { ModeConfig } from "@tumble-code/types"

vi.mock("../../../utils/fs")
vi.mock("../../../utils/path")
vi.mock("../../../utils/globalContext")

vi.mock("../../mentions/resolveImageMentions", () => ({
	resolveImageMentions: vi.fn(async ({ text, images }: { text: string; images?: string[] }) => ({
		text,
		images: [...(images ?? []), "data:image/png;base64,from-mention"],
	})),
}))

import { resolveImageMentions } from "../../mentions/resolveImageMentions"
import { Terminal } from "../../../integrations/terminal/Terminal"
import { TerminalRegistry } from "../../../integrations/terminal/TerminalRegistry"

describe("webviewMessageHandler - image mentions", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockClineProvider.getState = vi.fn().mockResolvedValue({
			maxImageFileSize: 5,
			maxTotalImageSize: 20,
		})
	})

	it("should resolve image mentions for askResponse payloads", async () => {
		const mockHandleWebviewAskResponse = vi.fn()
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/workspace",
			rooIgnoreController: undefined,
			handleWebviewAskResponse: mockHandleWebviewAskResponse,
			api: { getModel: () => ({ id: "m", info: { supportsImages: true, maxImageSide: 1568 } }) },
		} as any)

		await webviewMessageHandler(mockClineProvider, {
			type: "askResponse",
			askResponse: "messageResponse",
			text: "See @/img.png",
			images: [],
		})

		expect(vi.mocked(resolveImageMentions)).toHaveBeenCalledWith(
			expect.objectContaining({
				supportsImages: true,
				imageLimits: { maxImageSide: 1568, maxImageBytes: 5 * 1024 * 1024 },
			}),
		)
		expect(mockHandleWebviewAskResponse).toHaveBeenCalledWith("messageResponse", "See @/img.png", [
			"data:image/png;base64,from-mention",
		])
	})
})

describe("webviewMessageHandler - requestProviderModels", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockClineProvider.getState = vi.fn().mockResolvedValue({ apiConfiguration: {} })
	})

	it("returns a correlated unified response", async () => {
		const models: ModelRecord = {
			"model-1": { maxTokens: 4096, contextWindow: 8192, supportsPromptCache: false },
		}
		mockGetModels.mockResolvedValue(models)

		await webviewMessageHandler(mockClineProvider, {
			type: "requestProviderModels",
			modelSourceRequest: {
				requestId: "request-1",
				source: { id: "ollama", kind: "local", payload: "models" },
				provider: "ollama",
				options: { baseUrl: "http://localhost:11434" },
			},
		})

		expect(mockGetModels).toHaveBeenCalledWith({
			provider: "ollama",
			baseUrl: "http://localhost:11434",
			apiKey: undefined,
		})
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "providerModels",
			modelSourceResult: {
				requestId: "request-1",
				sourceId: "ollama",
				models,
			},
		})
	})

	it("returns errors through the same correlated response", async () => {
		mockGetModels.mockRejectedValue(new Error("unavailable"))

		await webviewMessageHandler(mockClineProvider, {
			type: "requestProviderModels",
			modelSourceRequest: {
				requestId: "request-2",
				source: { id: "litellm", kind: "remote", payload: "models" },
			},
		})

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "providerModels",
			modelSourceResult: {
				requestId: "request-2",
				sourceId: "litellm",
				error: "unavailable",
			},
		})
	})
})

describe("webviewMessageHandler - requestOpenAiCodexModels", () => {
	let fetchMock: Mock

	beforeEach(() => {
		vi.clearAllMocks()
		fetchMock = vi.fn()
		vi.stubGlobal("fetch", fetchMock)
		mockGetAccessToken.mockResolvedValue(null)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("posts an error without a request when not signed in", async () => {
		await webviewMessageHandler(mockClineProvider, { type: "requestOpenAiCodexModels" })

		expect(fetchMock).not.toHaveBeenCalled()
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "openAiCodexModels",
			error: "Not signed in with ChatGPT",
		})
	})

	it("lists the account's picker models from GET /v1/models with the access token", async () => {
		mockGetAccessToken.mockResolvedValue("token")
		fetchMock.mockResolvedValue(
			Response.json({
				models: [
					{ slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list" },
					{ slug: "internal-model", display_name: "Internal", visibility: "hide" },
					{ slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", visibility: "list" },
				],
			}),
		)

		await webviewMessageHandler(mockClineProvider, { type: "requestOpenAiCodexModels" })

		const [url, init] = fetchMock.mock.calls[0]!
		expect(url).toBe("https://api.openai.com/v1/models")
		expect(init.headers).toEqual({ Authorization: "Bearer token" })
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "openAiCodexModels",
			values: { modelIds: ["gpt-6.2-sol", "gpt-6.3-astra"] },
		})
	})

	it("posts the status and body when the listing fails", async () => {
		mockGetAccessToken.mockResolvedValue("token")
		fetchMock.mockResolvedValue(new Response('{"detail":"not enabled"}', { status: 503 }))

		await webviewMessageHandler(mockClineProvider, { type: "requestOpenAiCodexModels" })

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "openAiCodexModels",
			error: 'Listing the ChatGPT plan models failed: 503 {"detail":"not enabled"}',
		})
	})
})

describe("webviewMessageHandler - deleteCustomMode", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(getWorkspacePath).mockReturnValue("/mock/workspace")
		vi.mocked(vscode.window.showErrorMessage).mockResolvedValue(undefined)
		vi.mocked(ensureSettingsDirectoryExists).mockResolvedValue("/mock/global/storage/.roo")
	})

	// The manager deletes the rules folder together with the mode; the handler only reports
	// the folder for the webview's confirmation dialog.
	it("reports an existing rules folder on a check request and deletes nothing", async () => {
		const slug = "test-check-mode"
		const rulesFolderPath = path.join("/mock/workspace", ".roo", `rules-${slug}`)
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{ name: "Check", slug, roleDefinition: "Role", groups: [], source: "project" } as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(true)

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug, checkOnly: true })

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "deleteCustomModeCheck",
			slug,
			rulesFolderPath,
		})
		expect(mockClineProvider.customModesManager.deleteCustomMode).not.toHaveBeenCalled()
		expect(fs.rm).not.toHaveBeenCalled()
	})

	// The manager deletes the rules folder with the mode. The running task reads its own mode,
	// so the switch to the default mode must go through handleModeSwitch; only overwriting the
	// shared "mode" state would leave the task running in the deleted mode.
	it("deletes a mode through the manager and switches the task to the default mode", async () => {
		const slug = "test-deleted-mode"
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{ name: "Deleted", slug, roleDefinition: "Role", groups: [], source: "global" } as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(true)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })

		expect(mockClineProvider.customModesManager.deleteCustomMode).toHaveBeenCalledWith(slug)
		expect(mockClineProvider.handleModeSwitch).toHaveBeenCalledWith(defaultModeSlug)
		expect(fs.rm).not.toHaveBeenCalled()
	})

	// With no workspace open a project mode has no rules folder. The handler used to fall back
	// to the relative ".roo/rules-<slug>", which resolves against the extension host's cwd.
	it("never offers or deletes a relative rules folder for a project mode with no workspace", async () => {
		const slug = "test-no-workspace"
		vi.mocked(getWorkspacePath).mockReturnValue("")
		vi.mocked(mockClineProvider.customModesManager.getCustomModes).mockResolvedValue([
			{ name: "No Workspace", slug, roleDefinition: "Role", groups: [], source: "project" } as ModeConfig,
		])
		vi.mocked(fsUtils.fileExistsAtPath).mockResolvedValue(true)
		vi.mocked(mockClineProvider.customModesManager.deleteCustomMode).mockResolvedValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug, checkOnly: true })
		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "deleteCustomModeCheck",
			slug,
			rulesFolderPath: undefined,
		})

		await webviewMessageHandler(mockClineProvider, { type: "deleteCustomMode", slug })
		expect(mockClineProvider.customModesManager.deleteCustomMode).toHaveBeenCalledWith(slug)
		expect(fs.rm).not.toHaveBeenCalled()
	})
})

describe("webviewMessageHandler - mcpEnabled", () => {
	let mockMcpHub: any

	beforeEach(() => {
		vi.clearAllMocks()

		// Create a mock McpHub instance
		mockMcpHub = {
			handleMcpEnabledChange: vi.fn().mockResolvedValue(undefined),
		}

		// Ensure provider exposes getMcpHub and returns our mock
		;(mockClineProvider as any).getMcpHub = vi.fn().mockReturnValue(mockMcpHub)
	})

	it.each([true, false])("hands mcpEnabled=%s to the McpHub and posts the state", async (enabled) => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { mcpEnabled: enabled },
		})

		expect(mockMcpHub.handleMcpEnabledChange).toHaveBeenCalledExactlyOnceWith(enabled)
		expect(mockClineProvider.postStateToWebviewWithoutClineMessages).toHaveBeenCalledTimes(1)
	})

	it("handles missing McpHub instance gracefully and still posts state", async () => {
		;(mockClineProvider as any).getMcpHub = vi.fn().mockReturnValue(undefined)

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { mcpEnabled: true },
		})

		expect(mockClineProvider.postStateToWebviewWithoutClineMessages).toHaveBeenCalledTimes(1)
	})
})

describe("webviewMessageHandler - terminalProfile", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		Terminal.setTerminalProfile(undefined)
	})

	afterEach(() => {
		Terminal.setTerminalProfile(undefined)
		vi.restoreAllMocks()
	})

	it("normalizes and persists a saved terminalProfile, then closes stale idle terminals", async () => {
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: " Git Bash " },
		})

		expect(Terminal.getTerminalProfile()).toBe("Git Bash")
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", "Git Bash")
		expect(closeIdleTerminalsSpy).toHaveBeenCalledTimes(1)
	})

	it("does not close idle terminals when hydration sends the unchanged profile", async () => {
		Terminal.setTerminalProfile("Git Bash")
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: " Git Bash " },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", "Git Bash")
		expect(closeIdleTerminalsSpy).not.toHaveBeenCalled()
	})

	it("clears the persisted profile when SettingsView sends the empty-string sentinel", async () => {
		Terminal.setTerminalProfile("Git Bash")
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: "" },
		})

		expect(Terminal.getTerminalProfile()).toBeUndefined()
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", undefined)
		expect(closeIdleTerminalsSpy).toHaveBeenCalledTimes(1)
	})

	it("does not close idle terminals when the empty-string sentinel leaves the profile unset", async () => {
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: "" },
		})

		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", undefined)
		expect(closeIdleTerminalsSpy).not.toHaveBeenCalled()
	})

	it("treats non-string terminalProfile values as unset", async () => {
		Terminal.setTerminalProfile("Git Bash")
		const closeIdleTerminalsSpy = vi.spyOn(TerminalRegistry, "closeIdleTerminals").mockImplementation(() => {})

		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalProfile: 42 as any },
		})

		expect(Terminal.getTerminalProfile()).toBeUndefined()
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalProfile", undefined)
		expect(closeIdleTerminalsSpy).toHaveBeenCalledTimes(1)
	})
})

describe("webviewMessageHandler - plain terminal settings", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("routes a table setting into the matching Terminal setter and persists it", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateSettings",
			updatedSettings: { terminalCommandDelay: 250 },
		})

		expect(Terminal.getCommandDelay()).toBe(250)
		expect(mockClineProvider.contextProxy.setValue).toHaveBeenCalledWith("terminalCommandDelay", 250)

		Terminal.setCommandDelay(0)
	})
})

describe("webviewMessageHandler - requestTerminalProfiles", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("posts available profile names", async () => {
		vi.spyOn(Terminal, "getAvailableProfileNames").mockReturnValue(["Git Bash", "bash"])

		await webviewMessageHandler(mockClineProvider, { type: "requestTerminalProfiles" })

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "terminalProfiles",
			profiles: ["Git Bash", "bash"],
		})
	})

	it("posts an empty array when profile discovery throws", async () => {
		vi.spyOn(Terminal, "getAvailableProfileNames").mockImplementation(() => {
			throw new Error("config error")
		})

		await webviewMessageHandler(mockClineProvider, { type: "requestTerminalProfiles" })

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "terminalProfiles",
			profiles: [],
		})
	})
})

describe("webviewMessageHandler - openTerminalProfilePicker", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("executes the VS Code selectDefaultShell command", async () => {
		await webviewMessageHandler(mockClineProvider, { type: "openTerminalProfilePicker" })
		expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.terminal.selectDefaultShell")
	})
})

describe("webviewMessageHandler - requestCommands", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("includes skill slug commands and dedupes duplicate skill names while preserving first skill entry", async () => {
		mockGetCommands.mockResolvedValue([])

		const getTaskMode = vi.fn().mockResolvedValue("code")
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/workspace",
			getTaskMode,
		} as unknown as ReturnType<ClineProvider["getCurrentTask"]>)

		const getSkillsForMode = vi.fn().mockReturnValue([
			{
				name: "skill-slug-entry",
				description: "Primary skill slug",
				path: "/mock/.roo/skills/skill-slug-entry/SKILL.md",
				source: "project",
				modeSlugs: ["code"],
			},
			{
				name: "skill-slug-entry",
				description: "Duplicate skill slug",
				path: "/mock/.roo/skills/duplicate-skill/SKILL.md",
				source: "global",
				modeSlugs: ["code"],
			},
			{
				name: "another-skill-slug",
				description: "Another skill-generated command",
				path: "/mock/.roo/skills/another-skill-slug/SKILL.md",
				source: "global",
				modeSlugs: ["code"],
			},
		])

		vi.mocked(mockClineProvider.getSkillsManager).mockReturnValue({
			getSkillsForMode,
			whenReady: vi.fn().mockResolvedValue(undefined),
		} as unknown as ReturnType<ClineProvider["getSkillsManager"]>)

		await webviewMessageHandler(mockClineProvider, { type: "requestCommands" })

		const commandMessageCall = vi
			.mocked(mockClineProvider.postMessageToWebview)
			.mock.calls.find(([postedMessage]) => postedMessage.type === "commands")
		expect(commandMessageCall).toBeDefined()

		const commandMessage = commandMessageCall?.[0]
		expect(commandMessage?.commands).toEqual(
			expect.arrayContaining([
				{
					name: "skill-slug-entry",
					source: "project",
					filePath: "/mock/.roo/skills/skill-slug-entry/SKILL.md",
					description: "Primary skill slug",
				},
				{
					name: "another-skill-slug",
					source: "global",
					filePath: "/mock/.roo/skills/another-skill-slug/SKILL.md",
					description: "Another skill-generated command",
				},
			]),
		)

		expect(commandMessage?.commands?.filter((command) => command.name === "skill-slug-entry")).toHaveLength(1)
	})

	it("lists built-in commands and skills, and a built-in command wins over a skill of the same name", async () => {
		mockGetCommands.mockResolvedValue([
			{
				name: "init",
				content: "built-in body",
				source: "built-in",
				filePath: "<built-in:init>",
				description: "Init command",
			},
		])

		const getTaskMode = vi.fn().mockResolvedValue("code")
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/workspace",
			getTaskMode,
		} as unknown as ReturnType<ClineProvider["getCurrentTask"]>)

		const getSkillsForMode = vi.fn().mockReturnValue([
			{
				name: "init",
				description: "Init skill",
				path: "/mock/.roo/skills/init/SKILL.md",
				source: "global",
				modeSlugs: ["code"],
			},
			{
				name: "skill-only",
				description: "Skill-generated command",
				path: "/mock/.roo/skills/skill-only/SKILL.md",
				source: "project",
				modeSlugs: ["code"],
			},
		])

		vi.mocked(mockClineProvider.getSkillsManager).mockReturnValue({
			getSkillsForMode,
			whenReady: vi.fn().mockResolvedValue(undefined),
		} as unknown as ReturnType<ClineProvider["getSkillsManager"]>)

		await webviewMessageHandler(mockClineProvider, { type: "requestCommands" })

		expect(getSkillsForMode).toHaveBeenCalledWith("code")

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "commands",
			commands: [
				{
					name: "init",
					source: "built-in",
					filePath: "<built-in:init>",
					description: "Init command",
					argumentHint: undefined,
				},
				{
					name: "skill-only",
					source: "project",
					filePath: "/mock/.roo/skills/skill-only/SKILL.md",
					description: "Skill-generated command",
				},
			],
		})
	})

	it("lists only the built-in commands when the skills manager is unavailable", async () => {
		mockGetCommands.mockResolvedValue([
			{
				name: "build",
				content: "build command",
				source: "built-in",
				filePath: "<built-in:build>",
				description: "Build command",
				argumentHint: "target",
			},
		])

		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			cwd: "/mock/workspace",
		} as unknown as ReturnType<ClineProvider["getCurrentTask"]>)

		vi.mocked(mockClineProvider.getSkillsManager).mockReturnValue(undefined)

		await webviewMessageHandler(mockClineProvider, { type: "requestCommands" })

		expect(mockClineProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "commands",
			commands: [
				{
					name: "build",
					source: "built-in",
					filePath: "<built-in:build>",
					description: "Build command",
					argumentHint: "target",
				},
			],
		})
	})
})

describe("webviewMessageHandler - downloadErrorDiagnostics", () => {
	beforeEach(() => {
		vi.clearAllMocks()

		// Ensure contextProxy has a globalStorageUri for the handler
		;(mockClineProvider as any).contextProxy.globalStorageUri = { fsPath: "/mock/global/storage" }

		// Provide a current task with a stable ID
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue({
			taskId: "test-task-id",
		} as any)
	})

	it("calls generateErrorDiagnostics with correct parameters", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "downloadErrorDiagnostics",
			values: {
				timestamp: "2025-01-01T00:00:00.000Z",
				version: "1.2.3",
				provider: "test-provider",
				model: "test-model",
				details: "Sample error details",
			},
		} as any)

		// Verify generateErrorDiagnostics was called with the correct parameters
		expect(generateErrorDiagnostics).toHaveBeenCalledTimes(1)
		expect(generateErrorDiagnostics).toHaveBeenCalledWith({
			taskId: "test-task-id",
			globalStoragePath: "/mock/global/storage",
			values: {
				timestamp: "2025-01-01T00:00:00.000Z",
				version: "1.2.3",
				provider: "test-provider",
				model: "test-model",
				details: "Sample error details",
			},
		})
	})

	it("shows error when no active task", async () => {
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue(null as any)

		await webviewMessageHandler(mockClineProvider, {
			type: "downloadErrorDiagnostics",
			values: {},
		} as any)

		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("No active task to generate diagnostics for")
		expect(generateErrorDiagnostics).not.toHaveBeenCalled()
	})
})

describe("webviewMessageHandler - updateTodoList (DEF-C3)", () => {
	const edited = [{ id: "e1", content: "edited by user", status: "pending" }]
	let foreground: { taskId: string; pendingTodoList?: unknown }
	let background: { taskId: string; pendingTodoList?: unknown }

	beforeEach(() => {
		vi.clearAllMocks()
		foreground = { taskId: "fg-task" }
		background = { taskId: "bg-task" }
		vi.mocked(mockClineProvider.getCurrentTask).mockReturnValue(
			foreground as unknown as ReturnType<ClineProvider["getCurrentTask"]>,
		)
		;(mockClineProvider as any).getBackgroundTask = vi.fn((id: string) =>
			id === background.taskId ? background : undefined,
		)
	})

	it("stores the edited list on the task named by taskId, not on the foreground task", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateTodoList",
			taskId: "bg-task",
			payload: { todos: edited },
		} as any)

		expect(background.pendingTodoList).toEqual(edited)
		expect(foreground.pendingTodoList).toBeUndefined()
	})

	it("falls back to the foreground task when no taskId is given", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateTodoList",
			payload: { todos: edited },
		} as any)

		expect(foreground.pendingTodoList).toEqual(edited)
		expect(background.pendingTodoList).toBeUndefined()
	})

	it("drops an edit addressed to a task that no longer exists", async () => {
		await webviewMessageHandler(mockClineProvider, {
			type: "updateTodoList",
			taskId: "gone-task",
			payload: { todos: edited },
		} as any)

		expect(foreground.pendingTodoList).toBeUndefined()
		expect(background.pendingTodoList).toBeUndefined()
	})
})
