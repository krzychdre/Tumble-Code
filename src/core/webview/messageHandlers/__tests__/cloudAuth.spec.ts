// npx vitest run core/webview/messageHandlers/__tests__/cloudAuth.spec.ts

const cloud = vi.hoisted(() => ({
	login: vi.fn(),
	logout: vi.fn(),
	handleAuthCallback: vi.fn(),
	updateUserSettings: vi.fn(),
	hasInstance: vi.fn(() => true),
	isAuthenticated: vi.fn(() => true),
	cloudAPI: {
		listCloudTasks: vi.fn(),
		deleteCloudTask: vi.fn(),
		unshareTask: vi.fn(),
		getCloudTaskHandoff: vi.fn(),
	},
}))

const envMocks = vi.hoisted(() => ({
	openExternal: vi.fn(async () => true),
	clipboardWriteText: vi.fn(async () => undefined),
}))

vi.mock("vscode", () => ({
	window: { showErrorMessage: vi.fn(), showInformationMessage: vi.fn() },
	env: {
		openExternal: envMocks.openExternal,
		clipboard: { writeText: envMocks.clipboardWriteText },
	},
	Uri: {
		parse: (value: string) => ({
			toString: () => value,
			query: (() => {
				try {
					return new URL(value).search.slice(1)
				} catch {
					return ""
				}
			})(),
		}),
	},
}))
vi.mock("@tumble-code/cloud", () => ({
	CloudService: {
		instance: cloud,
		hasInstance: () => cloud.hasInstance(),
	},
	getTumbleCodeApiUrl: () => "https://cloud.example:8443",
}))
vi.mock("@tumble-code/telemetry", () => ({ TelemetryService: { instance: { captureEvent: vi.fn() } } }))
vi.mock("../../../../i18n", () => ({ t: (key: string) => key }))
const cloudStart = vi.hoisted(() => ({ waitForCloudStart: vi.fn(async () => {}) }))
vi.mock("../../../../extension/cloudStartup", () => cloudStart)

import type { HandlerContext } from "../context"
import { cloudAuthHandlers } from "../cloudAuth"

function makeContext() {
	const postMessageToWebview = vi.fn().mockResolvedValue(undefined)
	const postStateToWebviewWithoutClineMessages = vi.fn().mockResolvedValue(undefined)
	const createTask = vi.fn().mockResolvedValue(undefined)
	return {
		ctx: {
			provider: { postMessageToWebview, postStateToWebviewWithoutClineMessages, createTask },
		} as unknown as HandlerContext,
		postMessageToWebview,
		postStateToWebviewWithoutClineMessages,
		createTask,
	}
}

describe("cloud sign-in handlers", () => {
	beforeEach(() => vi.clearAllMocks())

	it("rooCloudSignIn keeps the editor's deep link when no auth redirect is given", async () => {
		const { ctx, postMessageToWebview } = makeContext()

		await cloudAuthHandlers.rooCloudSignIn!(ctx, { type: "rooCloudSignIn" })

		expect(cloud.login).toHaveBeenCalledWith()
		expect(postMessageToWebview).not.toHaveBeenCalled()
	})

	it("rooCloudSignIn passes the CLI's loopback auth redirect to the cloud", async () => {
		const { ctx } = makeContext()

		await cloudAuthHandlers.rooCloudSignIn!(ctx, { type: "rooCloudSignIn", authRedirect: "http://127.0.0.1:53682" })

		expect(cloud.login).toHaveBeenCalledWith({ authRedirect: "http://127.0.0.1:53682" })
	})

	// The CLI's /login can arrive while the cloud is still starting in the background.
	it("rooCloudSignIn waits for the background cloud start", async () => {
		let finishStart: () => void = () => {}
		cloudStart.waitForCloudStart.mockReturnValueOnce(new Promise<void>((resolve) => (finishStart = resolve)))
		const { ctx } = makeContext()

		const handled = cloudAuthHandlers.rooCloudSignIn!(ctx, {
			type: "rooCloudSignIn",
			authRedirect: "http://127.0.0.1:53682",
		})
		await Promise.resolve()
		expect(cloud.login).not.toHaveBeenCalled()

		finishStart()
		await handled
		expect(cloud.login).toHaveBeenCalledTimes(1)
	})

	it("rooCloudSignIn reports a failed start as a cloudAuthResult", async () => {
		cloud.login.mockRejectedValueOnce(new Error("auth redirect must be a loopback address"))
		const { ctx, postMessageToWebview } = makeContext()

		await cloudAuthHandlers.rooCloudSignIn!(ctx, { type: "rooCloudSignIn", authRedirect: "http://evil.example" })

		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "cloudAuthResult",
			text: "rooCloudSignIn",
			success: false,
			error: "auth redirect must be a loopback address",
		})
	})

	it("rooCloudManualUrl exchanges the callback and reports success", async () => {
		const { ctx, postMessageToWebview } = makeContext()

		await cloudAuthHandlers.rooCloudManualUrl!(ctx, {
			type: "rooCloudManualUrl",
			text: "http://127.0.0.1:53682/auth/clerk/callback?code=t1&state=s1",
		})

		expect(cloud.handleAuthCallback).toHaveBeenCalledWith("t1", "s1", null)
		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "cloudAuthResult",
			text: "rooCloudManualUrl",
			success: true,
		})
	})

	it("rooCloudManualUrl reports a failed exchange", async () => {
		cloud.handleAuthCallback.mockRejectedValueOnce(new Error("Invalid state parameter"))
		const { ctx, postMessageToWebview } = makeContext()

		await cloudAuthHandlers.rooCloudManualUrl!(ctx, {
			type: "rooCloudManualUrl",
			text: "http://127.0.0.1:53682/auth/clerk/callback?code=t1&state=forged",
		})

		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "cloudAuthResult",
			text: "rooCloudManualUrl",
			success: false,
			error: "Invalid state parameter",
		})
	})

	it("rooCloudSignOut reports success and failure", async () => {
		const { ctx, postMessageToWebview } = makeContext()

		await cloudAuthHandlers.rooCloudSignOut!(ctx, { type: "rooCloudSignOut" })
		expect(postMessageToWebview).toHaveBeenLastCalledWith({
			type: "cloudAuthResult",
			text: "rooCloudSignOut",
			success: true,
		})

		cloud.logout.mockRejectedValueOnce(new Error("disk full"))
		await cloudAuthHandlers.rooCloudSignOut!(ctx, { type: "rooCloudSignOut" })
		expect(postMessageToWebview).toHaveBeenLastCalledWith({
			type: "cloudAuthResult",
			text: "rooCloudSignOut",
			success: false,
			error: "disk full",
		})
	})

	it("taskSyncEnabled does not revert or show error when updateUserSettings succeeds", async () => {
		const vscode = await import("vscode")
		cloud.updateUserSettings.mockResolvedValueOnce(true)
		const { ctx, postStateToWebviewWithoutClineMessages } = makeContext()

		await cloudAuthHandlers.taskSyncEnabled!(ctx, { type: "taskSyncEnabled", bool: true })

		expect(cloud.updateUserSettings).toHaveBeenCalledWith({ taskSyncEnabled: true })
		expect(postStateToWebviewWithoutClineMessages).not.toHaveBeenCalled()
		expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
	})

	it("taskSyncEnabled calls postStateToWebviewWithoutClineMessages and shows error when updateUserSettings returns false", async () => {
		const vscode = await import("vscode")
		cloud.updateUserSettings.mockResolvedValueOnce(false)
		const { ctx, postStateToWebviewWithoutClineMessages } = makeContext()

		await cloudAuthHandlers.taskSyncEnabled!(ctx, { type: "taskSyncEnabled", bool: false })

		expect(postStateToWebviewWithoutClineMessages).toHaveBeenCalledTimes(1)
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("Failed to update task sync setting.")
	})

	it("taskSyncEnabled calls postStateToWebviewWithoutClineMessages and shows error when updateUserSettings throws", async () => {
		const vscode = await import("vscode")
		cloud.updateUserSettings.mockRejectedValueOnce(new Error("network down"))
		const { ctx, postStateToWebviewWithoutClineMessages } = makeContext()

		await cloudAuthHandlers.taskSyncEnabled!(ctx, { type: "taskSyncEnabled", bool: true })

		expect(postStateToWebviewWithoutClineMessages).toHaveBeenCalledTimes(1)
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("Failed to update task sync setting.")
	})
})

describe("cloud session explorer handlers", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		cloud.hasInstance.mockReturnValue(true)
		cloud.isAuthenticated.mockReturnValue(true)
		envMocks.openExternal.mockResolvedValue(true)
	})

	it("requestCloudTasks echoes requestId on success and error", async () => {
		const { ctx, postMessageToWebview } = makeContext()
		cloud.cloudAPI.listCloudTasks.mockResolvedValueOnce({
			tasks: [],
			total: 0,
			limit: 25,
			offset: 0,
			hasMore: false,
		})

		await cloudAuthHandlers.requestCloudTasks!(ctx, { type: "requestCloudTasks", requestId: "42" })
		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "cloudTasks",
			requestId: "42",
			cloudTasks: { tasks: [], total: 0, limit: 25, offset: 0, hasMore: false },
		})

		cloud.cloudAPI.listCloudTasks.mockRejectedValueOnce(new Error("boom"))
		await cloudAuthHandlers.requestCloudTasks!(ctx, { type: "requestCloudTasks", requestId: "43" })
		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "cloudTasks",
			requestId: "43",
			error: "boom",
		})
	})

	it("rejects unsafe task IDs in open, delete, unshare, and copyCloudShareUrl", async () => {
		const { ctx, postMessageToWebview } = makeContext()

		for (const badId of ["", "../evil", "a/b"]) {
			await cloudAuthHandlers.openCloudTask!(ctx, { type: "openCloudTask", taskId: badId })
			expect(postMessageToWebview).toHaveBeenLastCalledWith({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "open", taskId: badId, success: false, error: "Invalid task ID" },
			})

			await cloudAuthHandlers.deleteCloudTask!(ctx, { type: "deleteCloudTask", taskId: badId })
			expect(postMessageToWebview).toHaveBeenLastCalledWith({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "delete", taskId: badId, success: false, error: "Invalid task ID" },
			})

			await cloudAuthHandlers.unshareCloudTask!(ctx, { type: "unshareCloudTask", taskId: badId })
			expect(postMessageToWebview).toHaveBeenLastCalledWith({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "unshare", taskId: badId, success: false, error: "Invalid task ID" },
			})
		}

		await cloudAuthHandlers.copyCloudShareUrl!(ctx, {
			type: "copyCloudShareUrl",
			taskId: "../evil",
			shareUrl: "https://cloud.example:8443/shared/tok",
		})
		expect(postMessageToWebview).toHaveBeenLastCalledWith({
			type: "cloudTaskActionResult",
			cloudTaskActionResult: {
				action: "copyShareUrl",
				taskId: "../evil",
				success: false,
				error: "Invalid task ID",
			},
		})
		expect(envMocks.openExternal).not.toHaveBeenCalled()
		expect(envMocks.clipboardWriteText).not.toHaveBeenCalled()
		expect(cloud.cloudAPI.deleteCloudTask).not.toHaveBeenCalled()
		expect(cloud.cloudAPI.unshareTask).not.toHaveBeenCalled()
	})

	it("rejects foreign-origin phishing and non-http(s) URLs in copyCloudShareUrl", async () => {
		const { ctx, postMessageToWebview } = makeContext()

		for (const badUrl of [
			"https://evil.example/shared/tok",
			"https://cloud.example/shared/tok", // wrong port => wrong origin
			"javascript:alert(1)",
			"file:///etc/passwd",
		]) {
			await cloudAuthHandlers.copyCloudShareUrl!(ctx, {
				type: "copyCloudShareUrl",
				taskId: "task-1",
				shareUrl: badUrl,
			})
			expect(postMessageToWebview).toHaveBeenLastCalledWith({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "copyShareUrl",
					taskId: "task-1",
					success: false,
					error: "Invalid share URL",
				},
			})
		}
		expect(envMocks.clipboardWriteText).not.toHaveBeenCalled()

		await cloudAuthHandlers.copyCloudShareUrl!(ctx, {
			type: "copyCloudShareUrl",
			taskId: "task-1",
			shareUrl: "https://cloud.example:8443/shared/tok",
		})
		expect(envMocks.clipboardWriteText).toHaveBeenCalledWith("https://cloud.example:8443/shared/tok")
		expect(postMessageToWebview).toHaveBeenLastCalledWith({
			type: "cloudTaskActionResult",
			cloudTaskActionResult: { action: "copyShareUrl", taskId: "task-1", success: true },
		})
	})

	it("openCloudTask reports success=false when openExternal returns false", async () => {
		const { ctx, postMessageToWebview } = makeContext()
		envMocks.openExternal.mockResolvedValueOnce(false)

		await cloudAuthHandlers.openCloudTask!(ctx, { type: "openCloudTask", taskId: "task-1" })

		expect(envMocks.openExternal).toHaveBeenCalledTimes(1)
		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "cloudTaskActionResult",
			cloudTaskActionResult: {
				action: "open",
				taskId: "task-1",
				success: false,
				error: "Failed to open cloud task in browser",
			},
		})
	})

	it("handoffCloudTask rejects unsafe task IDs and unauthenticated state", async () => {
		const { ctx, postMessageToWebview, createTask } = makeContext()

		await cloudAuthHandlers.handoffCloudTask!(ctx, { type: "handoffCloudTask", taskId: "../escape" })
		expect(postMessageToWebview).toHaveBeenLastCalledWith({
			type: "cloudTaskActionResult",
			cloudTaskActionResult: {
				action: "handoff",
				taskId: "../escape",
				success: false,
				error: "Invalid task ID",
			},
		})
		expect(cloud.cloudAPI.getCloudTaskHandoff).not.toHaveBeenCalled()
		expect(createTask).not.toHaveBeenCalled()

		cloud.isAuthenticated.mockReturnValueOnce(false)
		await cloudAuthHandlers.handoffCloudTask!(ctx, { type: "handoffCloudTask", taskId: "task-1" })
		expect(postMessageToWebview).toHaveBeenLastCalledWith({
			type: "cloudTaskActionResult",
			cloudTaskActionResult: {
				action: "handoff",
				taskId: "task-1",
				success: false,
				error: "common:errors.share_auth_required",
			},
		})
		expect(createTask).not.toHaveBeenCalled()
	})

	it("handoffCloudTask caps oversized payloads and seeds a new local task", async () => {
		const { ctx, postMessageToWebview, createTask } = makeContext()
		cloud.cloudAPI.getCloudTaskHandoff.mockResolvedValueOnce({
			taskId: "task-big",
			title: "Big session",
			status: "open",
			createdAt: "2027-01-01T00:00:00Z",
			updatedAt: "2027-01-01T01:00:00Z",
			handoffMarkdown: "x".repeat(250_000),
			truncated: false,
			messages: [{ role: "user", text: "tail message" }],
		})

		await cloudAuthHandlers.handoffCloudTask!(ctx, { type: "handoffCloudTask", taskId: "task-big" })

		expect(cloud.cloudAPI.getCloudTaskHandoff).toHaveBeenCalledWith("task-big", { includeMessages: true })
		expect(createTask).toHaveBeenCalledTimes(1)
		const prompt = createTask.mock.calls[0]?.[0] as string
		expect(prompt.length).toBeLessThanOrEqual(200_000)
		expect(prompt).toContain("[Handoff briefing truncated due to size limit.]")
		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "cloudTaskActionResult",
			cloudTaskActionResult: { action: "handoff", taskId: "task-big", success: true },
		})
	})

	it("handoffCloudTask reports API errors cleanly", async () => {
		const { ctx, postMessageToWebview, createTask } = makeContext()
		cloud.cloudAPI.getCloudTaskHandoff.mockRejectedValueOnce(new Error("Resource not found"))

		await cloudAuthHandlers.handoffCloudTask!(ctx, { type: "handoffCloudTask", taskId: "task-404" })

		expect(createTask).not.toHaveBeenCalled()
		expect(postMessageToWebview).toHaveBeenCalledWith({
			type: "cloudTaskActionResult",
			cloudTaskActionResult: {
				action: "handoff",
				taskId: "task-404",
				success: false,
				error: "Resource not found",
			},
		})
	})
})
