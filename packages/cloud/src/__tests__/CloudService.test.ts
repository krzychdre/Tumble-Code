// npx vitest run src/__tests__/CloudService.test.ts

import * as vscode from "vscode"

import type { ClineMessage } from "@tumble-code/types"

import { TaskNotFoundError } from "../errors.js"
import { CloudService } from "../CloudService.js"
import { WebAuthService } from "../WebAuthService.js"
import { StaticTokenAuthService } from "../StaticTokenAuthService.js"
import { CloudSettingsService } from "../CloudSettingsService.js"
import { CloudShareService } from "../CloudShareService.js"
import { CloudTelemetryClient as TelemetryClient } from "../TelemetryClient.js"
import { LlmExchangeClient } from "../LlmExchangeClient.js"
import { RetryQueue } from "../retry-queue/index.js"

vi.mock("vscode", () => ({
	ExtensionContext: vi.fn(),
	window: {
		showInformationMessage: vi.fn(),
		showErrorMessage: vi.fn(),
	},
	env: {
		openExternal: vi.fn(),
	},
	Uri: {
		parse: vi.fn(),
	},
}))

vi.mock("../WebAuthService")

vi.mock("../CloudSettingsService")

vi.mock("../CloudShareService")

vi.mock("../TelemetryClient")

vi.mock("../LlmExchangeClient")

describe("CloudService", () => {
	let mockContext: vscode.ExtensionContext

	let mockAuthService: {
		initialize: ReturnType<typeof vi.fn>
		broadcast: ReturnType<typeof vi.fn>
		login: ReturnType<typeof vi.fn>
		logout: ReturnType<typeof vi.fn>
		isAuthenticated: ReturnType<typeof vi.fn>
		hasActiveSession: ReturnType<typeof vi.fn>
		getUserInfo: ReturnType<typeof vi.fn>
		getState: ReturnType<typeof vi.fn>
		getSessionToken: ReturnType<typeof vi.fn>
		handleCallback: ReturnType<typeof vi.fn>
		getStoredOrganizationId: ReturnType<typeof vi.fn>
		on: ReturnType<typeof vi.fn>
		off: ReturnType<typeof vi.fn>
		once: ReturnType<typeof vi.fn>
		emit: ReturnType<typeof vi.fn>
	}

	let mockSettingsService: {
		initialize: ReturnType<typeof vi.fn>
		getSettings: ReturnType<typeof vi.fn>
		getAllowList: ReturnType<typeof vi.fn>
		isTaskSyncEnabled: ReturnType<typeof vi.fn>
		dispose: ReturnType<typeof vi.fn>
		on: ReturnType<typeof vi.fn>
		off: ReturnType<typeof vi.fn>
	}

	let mockShareService: {
		shareTask: ReturnType<typeof vi.fn>
		canShareTask: ReturnType<typeof vi.fn>
	}

	let mockTelemetryClient: {
		backfillMessages: ReturnType<typeof vi.fn>
	}

	beforeEach(() => {
		CloudService.resetInstance()

		mockContext = {
			subscriptions: [],
			workspaceState: {
				get: vi.fn(),
				update: vi.fn(),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn(),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			},
			globalState: {
				get: vi.fn(),
				update: vi.fn(),
				setKeysForSync: vi.fn(),
				keys: vi.fn().mockReturnValue([]),
			},
			extensionUri: { scheme: "file", path: "/mock/path" },
			extensionPath: "/mock/path",
			extensionMode: 1,
			asAbsolutePath: vi.fn((relativePath: string) => `/mock/path/${relativePath}`),
			storageUri: { scheme: "file", path: "/mock/storage" },
			extension: {
				packageJSON: {
					version: "1.0.0",
				},
			},
		} as unknown as vscode.ExtensionContext

		mockAuthService = {
			initialize: vi.fn().mockResolvedValue(undefined),
			broadcast: vi.fn(),
			login: vi.fn(),
			logout: vi.fn(),
			isAuthenticated: vi.fn().mockReturnValue(false),
			hasActiveSession: vi.fn().mockReturnValue(false),
			getUserInfo: vi.fn(),
			getState: vi.fn().mockReturnValue("logged-out"),
			getSessionToken: vi.fn(),
			handleCallback: vi.fn(),
			getStoredOrganizationId: vi.fn().mockReturnValue(null),
			on: vi.fn(),
			off: vi.fn(),
			once: vi.fn(),
			emit: vi.fn(),
		}

		mockSettingsService = {
			initialize: vi.fn(),
			getSettings: vi.fn(),
			getAllowList: vi.fn(),
			isTaskSyncEnabled: vi.fn().mockReturnValue(true),
			dispose: vi.fn(),
			on: vi.fn(),
			off: vi.fn(),
		}

		mockShareService = {
			shareTask: vi.fn(),
			canShareTask: vi.fn().mockResolvedValue(true),
		}

		mockTelemetryClient = {
			backfillMessages: vi.fn().mockResolvedValue(undefined),
		}

		vi.mocked(WebAuthService).mockImplementation(function () {
			return mockAuthService as unknown as WebAuthService
		})

		vi.mocked(CloudSettingsService).mockImplementation(function () {
			return mockSettingsService as unknown as CloudSettingsService
		})

		vi.mocked(CloudShareService).mockImplementation(function () {
			return mockShareService as unknown as CloudShareService
		})

		vi.mocked(TelemetryClient).mockImplementation(function () {
			return mockTelemetryClient as unknown as TelemetryClient
		})
	})

	afterEach(() => {
		vi.clearAllMocks()
		CloudService.resetInstance()
	})

	describe("retry queue on logout", () => {
		it("drops legacy unowned queued requests on active-session even when user info is unavailable", async () => {
			// A request persisted by an earlier session in the legacy unowned format.
			vi.mocked(mockContext.workspaceState.get).mockImplementation((key: string) =>
				key === "roo.retryQueue"
					? [
							{
								id: "q1",
								url: "https://cloud.example/api/events",
								options: { method: "POST" },
								timestamp: 1,
								retryCount: 0,
								type: "telemetry",
							},
						]
					: undefined,
			)
			await CloudService.createInstance(mockContext, () => [], vi.fn())
			const [, authStateListener] = mockAuthService.on.mock.calls.find(
				([event]) => event === "auth-state-changed",
			)!
			// Signed in, but the user info (and so the queue's user id) never resolved.
			mockAuthService.getUserInfo.mockReturnValue(undefined)
			authStateListener({ state: "active-session", previousState: "attempting-session" })
			expect(mockContext.workspaceState.update).toHaveBeenCalledWith("roo.retryQueue", { requests: [] })

			vi.mocked(mockContext.workspaceState.update).mockClear()
			authStateListener({ state: "logged-out", previousState: "active-session" })

			expect(mockContext.workspaceState.update).toHaveBeenCalledWith("roo.retryQueue", { requests: [] })
		})
	})

	describe("createInstance", () => {
		it("should create and initialize CloudService instance", async () => {
			const mockLog = vi.fn()
			const secretValues = () => ["stored-key-value"]

			const cloudService = await CloudService.createInstance(mockContext, secretValues, mockLog)

			expect(cloudService).toBeInstanceOf(CloudService)
			expect(WebAuthService).toHaveBeenCalledWith(mockContext, expect.any(Function))
			expect(CloudSettingsService).toHaveBeenCalledWith(mockContext, mockAuthService, expect.any(Function))
			// Every client that sends to the cloud redacts with the extension's stored secrets.
			expect(TelemetryClient).toHaveBeenCalledWith(
				mockAuthService,
				mockSettingsService,
				secretValues,
				expect.any(RetryQueue),
			)
			expect(LlmExchangeClient).toHaveBeenCalledWith(mockAuthService, secretValues, mockLog)
			expect(cloudService.secretValues).toBe(secretValues)
		})

		it("should set up event listeners for CloudSettingsService", async () => {
			const mockLog = vi.fn()

			await CloudService.createInstance(mockContext, () => [], mockLog)

			expect(mockSettingsService.on).toHaveBeenCalledWith("settings-updated", expect.any(Function))
		})

		it("should throw error if instance already exists", async () => {
			await CloudService.createInstance(mockContext, () => [])

			await expect(CloudService.createInstance(mockContext, () => [])).rejects.toThrow(
				"CloudService instance already created",
			)
		})

		it("returns one instance to two concurrent calls", async () => {
			let finishAuthInit: () => void = () => {}
			mockAuthService.initialize.mockReturnValue(
				new Promise<void>((resolve) => {
					finishAuthInit = resolve
				}),
			)

			const first = CloudService.createInstance(mockContext, () => [])
			const second = CloudService.createInstance(mockContext, () => [])
			finishAuthInit()

			const [firstInstance, secondInstance] = await Promise.all([first, second])

			expect(firstInstance).toBe(secondInstance)
			expect(WebAuthService).toHaveBeenCalledTimes(1)
			expect(mockAuthService.initialize).toHaveBeenCalledTimes(1)
		})

		it("lets a later call retry after a failed initialization", async () => {
			mockAuthService.initialize.mockRejectedValueOnce(new Error("keyring unavailable"))

			await expect(CloudService.createInstance(mockContext, () => [])).rejects.toThrow(
				"Failed to initialize CloudService",
			)
			expect(CloudService.hasInstance()).toBe(false)

			const instance = await CloudService.createInstance(mockContext, () => [])

			expect(instance).toBeInstanceOf(CloudService)
			expect(CloudService.hasInstance()).toBe(true)
			expect(WebAuthService).toHaveBeenCalledTimes(2)
		})
	})

	describe("authentication methods", () => {
		let cloudService: CloudService

		beforeEach(async () => {
			cloudService = await CloudService.createInstance(mockContext, () => [])
		})

		it("should delegate login to AuthService", async () => {
			await cloudService.login()
			expect(mockAuthService.login).toHaveBeenCalled()
		})

		it("passes the login options (the CLI's loopback redirect) to AuthService", async () => {
			await cloudService.login({ authRedirect: "http://127.0.0.1:53682" })
			expect(mockAuthService.login).toHaveBeenCalledWith({ authRedirect: "http://127.0.0.1:53682" })
		})

		it("should delegate logout to AuthService", async () => {
			await cloudService.logout()
			expect(mockAuthService.logout).toHaveBeenCalled()
		})

		it("should delegate isAuthenticated to AuthService", () => {
			const result = cloudService.isAuthenticated()
			expect(mockAuthService.isAuthenticated).toHaveBeenCalled()
			expect(result).toBe(false)
		})

		it("should delegate hasActiveSession to AuthService", () => {
			const result = cloudService.hasActiveSession()
			expect(mockAuthService.hasActiveSession).toHaveBeenCalled()
			expect(result).toBe(false)
		})

		it("should delegate getUserInfo to AuthService", async () => {
			await cloudService.getUserInfo()
			expect(mockAuthService.getUserInfo).toHaveBeenCalled()
		})

		it("should return organization ID from user info", () => {
			const mockUserInfo = {
				name: "Test User",
				email: "test@example.com",
				organizationId: "org_123",
				organizationName: "Test Org",
				organizationRole: "admin",
			}
			mockAuthService.getUserInfo.mockReturnValue(mockUserInfo)

			const result = cloudService.getOrganizationId()
			expect(mockAuthService.getUserInfo).toHaveBeenCalled()
			expect(result).toBe("org_123")
		})

		it("should return null when no organization ID available", () => {
			mockAuthService.getUserInfo.mockReturnValue(null)

			const result = cloudService.getOrganizationId()
			expect(result).toBe(null)
		})

		it("should delegate getAuthState to AuthService", () => {
			const result = cloudService.getAuthState()
			expect(mockAuthService.getState).toHaveBeenCalled()
			expect(result).toBe("logged-out")
		})

		it("should delegate handleAuthCallback to AuthService", async () => {
			await cloudService.handleAuthCallback("code", "state")
			expect(mockAuthService.handleCallback).toHaveBeenCalledWith("code", "state", undefined)
		})

		it("should delegate handleAuthCallback with organizationId to AuthService", async () => {
			await cloudService.handleAuthCallback("code", "state", "org_123")
			expect(mockAuthService.handleCallback).toHaveBeenCalledWith("code", "state", "org_123")
		})
	})

	describe("organization settings methods", () => {
		let cloudService: CloudService

		beforeEach(async () => {
			cloudService = await CloudService.createInstance(mockContext, () => [])
		})

		it("should delegate getAllowList to SettingsService", () => {
			cloudService.getAllowList()
			expect(mockSettingsService.getAllowList).toHaveBeenCalled()
		})

		it("should delegate isTaskSyncEnabled to SettingsService", () => {
			const result = cloudService.isTaskSyncEnabled()
			expect(mockSettingsService.isTaskSyncEnabled).toHaveBeenCalled()
			expect(result).toBe(true)
		})
	})

	describe("error handling", () => {
		it("should throw error when accessing methods before initialization", () => {
			expect(() => CloudService.instance.login()).toThrow("CloudService not initialized")
		})

		it("should throw error when accessing instance before creation", () => {
			expect(() => CloudService.instance).toThrow("CloudService not initialized")
		})
	})

	describe("hasInstance", () => {
		it("should return false when no instance exists", () => {
			expect(CloudService.hasInstance()).toBe(false)
		})

		it("should return true when instance exists and is initialized", async () => {
			await CloudService.createInstance(mockContext, () => [])
			expect(CloudService.hasInstance()).toBe(true)
		})
	})

	// P9: extension activation starts the cloud in the background, so a task
	// can add chat messages while createInstance is still awaiting the auth
	// service (a keyring read). isEnabled() gates the per-message cloud capture
	// and must answer "no" in that window instead of throwing.
	describe("isEnabled while the instance is still initializing", () => {
		it("returns false instead of throwing before initialize() has finished", async () => {
			let finishAuthInit: () => void = () => {}
			mockAuthService.initialize.mockReturnValue(
				new Promise<void>((resolve) => {
					finishAuthInit = resolve
				}),
			)
			mockAuthService.isAuthenticated.mockReturnValue(true)

			const creating = CloudService.createInstance(mockContext, () => [])

			expect(CloudService.hasInstance()).toBe(false)
			expect(() => CloudService.isEnabled()).not.toThrow()
			expect(CloudService.isEnabled()).toBe(false)

			finishAuthInit()
			await creating

			expect(CloudService.isEnabled()).toBe(true)
		})
	})

	describe("dispose", () => {
		it("should dispose of all services and clean up", async () => {
			const cloudService = await CloudService.createInstance(mockContext, () => [])
			cloudService.dispose()

			expect(mockSettingsService.dispose).toHaveBeenCalled()
		})

		it("should remove event listeners from CloudSettingsService", async () => {
			// Create a mock that will pass the instanceof check
			const mockCloudSettingsService = Object.create(CloudSettingsService.prototype)
			Object.assign(mockCloudSettingsService, {
				initialize: vi.fn(),
				getSettings: vi.fn(),
				getAllowList: vi.fn(),
				dispose: vi.fn(),
				on: vi.fn(),
				off: vi.fn(),
			})

			// Override the mock to return our properly typed instance
			vi.mocked(CloudSettingsService).mockImplementation(function () {
				return mockCloudSettingsService
			})

			const cloudService = await CloudService.createInstance(mockContext, () => [])

			// Verify the listener was added
			expect(mockCloudSettingsService.on).toHaveBeenCalledWith("settings-updated", expect.any(Function))

			// Get the listener function that was registered
			const registeredListener = mockCloudSettingsService.on.mock.calls.find(
				(call: unknown[]) => call[0] === "settings-updated",
			)?.[1]

			cloudService.dispose()

			// Verify the listener was removed with the same function
			expect(mockCloudSettingsService.off).toHaveBeenCalledWith("settings-updated", registeredListener)
		})

		it("should handle disposal when using StaticSettingsService", async () => {
			// Reset the instance first
			CloudService.resetInstance()

			// Mock a StaticSettingsService (which doesn't extend CloudSettingsService)
			const mockStaticSettingsService = {
				initialize: vi.fn(),
				getSettings: vi.fn(),
				getAllowList: vi.fn(),
				dispose: vi.fn(),
				on: vi.fn(), // Add on method to avoid initialization error
				off: vi.fn(), // Add off method for disposal
			}

			// Override the mock to return a service that won't pass instanceof check
			vi.mocked(CloudSettingsService).mockImplementation(function () {
				return mockStaticSettingsService as unknown as CloudSettingsService
			})

			// This should not throw even though the service doesn't pass instanceof check
			const _cloudService = await CloudService.createInstance(mockContext, () => [])

			// Should not throw when disposing
			expect(() => _cloudService.dispose()).not.toThrow()

			// Should still call dispose on the settings service
			expect(mockStaticSettingsService.dispose).toHaveBeenCalled()
			// Should NOT call off method since it's not a CloudSettingsService instance
			expect(mockStaticSettingsService.off).not.toHaveBeenCalled()
		})

		it("should dispose StaticTokenAuthService when configured via TUMBLE_CODE_CLOUD_TOKEN", async () => {
			CloudService.resetInstance()
			vi.stubEnv("TUMBLE_CODE_CLOUD_TOKEN", "static-token")
			const disposeSpy = vi.spyOn(StaticTokenAuthService.prototype, "dispose")
			try {
				const cloudService = await CloudService.createInstance(mockContext, () => [])
				cloudService.dispose()
				expect(disposeSpy).toHaveBeenCalledTimes(1)
			} finally {
				disposeSpy.mockRestore()
				vi.unstubAllEnvs()
			}
		})
	})

	describe("settings event handling", () => {
		let _cloudService: CloudService

		beforeEach(async () => {
			_cloudService = await CloudService.createInstance(mockContext, () => [])
		})

		it("should emit settings-updated event when settings are updated", async () => {
			const settingsListener = vi.fn()
			_cloudService.on("settings-updated", settingsListener)

			// Get the settings listener that was registered with the settings service
			const serviceSettingsListener = mockSettingsService.on.mock.calls.find(
				(call: string[]) => call[0] === "settings-updated",
			)?.[1]

			expect(serviceSettingsListener).toBeDefined()

			// Simulate settings update event
			const settingsData = {
				settings: {
					version: 2,
					defaultSettings: {},
					allowList: { allowAll: true, providers: {} },
				},
				previousSettings: {
					version: 1,
					defaultSettings: {},
					allowList: { allowAll: true, providers: {} },
				},
			}
			serviceSettingsListener(settingsData)

			expect(settingsListener).toHaveBeenCalledWith(settingsData)
		})
	})

	describe("shareTask with ClineMessage retry logic", () => {
		let cloudService: CloudService

		beforeEach(async () => {
			// Reset mocks for shareTask tests
			vi.clearAllMocks()

			// Reset authentication state for shareTask tests
			mockAuthService.isAuthenticated.mockReturnValue(true)
			mockAuthService.hasActiveSession.mockReturnValue(true)
			mockAuthService.getState.mockReturnValue("active")

			cloudService = await CloudService.createInstance(mockContext, () => [])
		})

		it("should backfill the full local history up front, then share once", async () => {
			const taskId = "test-task-id"
			const visibility = "organization"
			const clineMessages: ClineMessage[] = [
				{
					ts: Date.now(),
					type: "say",
					say: "text",
					text: "Hello world",
				},
			]

			const expectedResult = {
				success: true,
				shareUrl: "https://example.com/share/123",
			}
			mockShareService.shareTask.mockResolvedValue(expectedResult)

			const result = await cloudService.shareTask(taskId, visibility, clineMessages)

			// The extension is the source of truth: it uploads the full local history
			// before sharing so a partial/missing server copy can't leak into the
			// shared view. One backfill, one (successful) share — no 404 retry.
			expect(mockTelemetryClient.backfillMessages).toHaveBeenCalledTimes(1)
			expect(mockTelemetryClient.backfillMessages).toHaveBeenCalledWith(clineMessages, taskId)
			expect(mockShareService.shareTask).toHaveBeenCalledTimes(1)
			expect(mockShareService.shareTask).toHaveBeenCalledWith(taskId, visibility)
			expect(result).toEqual(expectedResult)
		})

		it("should retry with backfill when TaskNotFoundError occurs", async () => {
			const taskId = "test-task-id"
			const visibility = "organization"
			const clineMessages: ClineMessage[] = [
				{
					ts: Date.now(),
					type: "say",
					say: "text",
					text: "Hello world",
				},
			]

			const expectedResult = {
				success: true,
				shareUrl: "https://example.com/share/123",
			}

			// First call throws TaskNotFoundError, second call succeeds
			mockShareService.shareTask
				.mockRejectedValueOnce(new TaskNotFoundError(taskId))
				.mockResolvedValueOnce(expectedResult)

			const result = await cloudService.shareTask(taskId, visibility, clineMessages)

			expect(mockShareService.shareTask).toHaveBeenCalledTimes(2)
			expect(mockShareService.shareTask).toHaveBeenNthCalledWith(1, taskId, visibility)
			expect(mockShareService.shareTask).toHaveBeenNthCalledWith(2, taskId, visibility)
			// Once up front, once more on the 404 fallback (the up-front backfill is
			// best-effort and may have silently failed on a network error).
			expect(mockTelemetryClient.backfillMessages).toHaveBeenCalledTimes(2)
			expect(mockTelemetryClient.backfillMessages).toHaveBeenCalledWith(clineMessages, taskId)
			expect(result).toEqual(expectedResult)
		})

		it("should not retry when TaskNotFoundError occurs but no clineMessages provided", async () => {
			const taskId = "test-task-id"
			const visibility = "organization"

			const taskNotFoundError = new TaskNotFoundError(taskId)
			mockShareService.shareTask.mockRejectedValue(taskNotFoundError)

			await expect(cloudService.shareTask(taskId, visibility)).rejects.toThrow(TaskNotFoundError)

			expect(mockShareService.shareTask).toHaveBeenCalledTimes(1)
			expect(mockTelemetryClient.backfillMessages).not.toHaveBeenCalled()
		})

		it("should not retry when non-TaskNotFoundError occurs", async () => {
			const taskId = "test-task-id"
			const visibility = "organization"
			const clineMessages: ClineMessage[] = [
				{
					ts: Date.now(),
					type: "say",
					say: "text",
					text: "Hello world",
				},
			]

			const genericError = new Error("Some other error")
			mockShareService.shareTask.mockRejectedValue(genericError)

			await expect(cloudService.shareTask(taskId, visibility, clineMessages)).rejects.toThrow(genericError)

			// The up-front backfill still runs, but a non-404 error is not retried.
			expect(mockTelemetryClient.backfillMessages).toHaveBeenCalledTimes(1)
			expect(mockShareService.shareTask).toHaveBeenCalledTimes(1)
		})

		it("forwards optional workspacePath to backfillMessages", async () => {
			const taskId = "test-task-id"
			const clineMessages: ClineMessage[] = [{ ts: Date.now(), type: "say", say: "text", text: "Hello" }]
			mockShareService.shareTask.mockResolvedValue({ success: true, shareUrl: "https://example.com/share/123" })

			await cloudService.shareTask(taskId, "organization", clineMessages, "/other/workspace")

			expect(mockTelemetryClient.backfillMessages).toHaveBeenCalledWith(clineMessages, taskId, "/other/workspace")
		})

		it("should work with default parameters", async () => {
			const taskId = "test-task-id"
			const expectedResult = {
				success: true,
				shareUrl: "https://example.com/share/123",
			}
			mockShareService.shareTask.mockResolvedValue(expectedResult)

			const result = await cloudService.shareTask(taskId)

			expect(mockShareService.shareTask).toHaveBeenCalledTimes(1)
			expect(mockShareService.shareTask).toHaveBeenCalledWith(taskId, "organization")
			expect(result).toEqual(expectedResult)
		})
	})
})
