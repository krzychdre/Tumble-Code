import type * as vscode from "vscode"

const createInstanceMock = vi.fn()
const offMock = vi.fn()

vi.mock("vscode", () => ({}))

vi.mock("@tumble-code/cloud", () => ({
	CloudService: {
		createInstance: (...args: unknown[]) => createInstanceMock(...args),
		hasInstance: () => true,
		instance: {
			off: (...args: unknown[]) => offMock(...args),
		},
	},
}))

vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		instance: { register: vi.fn() },
	},
}))

vi.mock("../../extension/cloudStartup", () => ({
	startCloudInBackground: (fn: () => Promise<void>) => fn(),
}))

import { bootstrapCloud } from "../bootstrapCloud"
import type { ContextProxy } from "../../core/config/ContextProxy"
import type { ClineProvider } from "../../core/webview/ClineProvider"

describe("bootstrapCloud", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("wires secret-like MCP env/header values, skips non-secret keys and malformed configs, and refreshes on MCP changes", async () => {
		let secretGetter: (() => readonly string[]) | undefined
		let onMcpChanged: (() => void) | undefined
		createInstanceMock.mockImplementation(async (_ctx: unknown, getSecrets: () => readonly string[]) => {
			secretGetter = getSecrets
			return { telemetryClient: undefined }
		})

		let servers: Array<{ name: string; config: unknown }> = [
			{
				name: "mcp-1",
				config: JSON.stringify({
					env: {
						GITHUB_TOKEN: "mcp-env-secret-123",
						NODE_ENV: "production",
						PATH: "/usr/local/bin",
					},
					headers: {
						Authorization: "Bearer mcp-header-secret-456",
						"X-Api-Key": "mcp-api-key-789",
						"Content-Type": "application/json",
						Accept: "text/event-stream",
					},
				}),
			},
			{ name: "mcp-bad-json", config: "{not valid json" },
			{ name: "mcp-array", config: JSON.stringify(["not-an-object"]) },
			{ name: "mcp-non-string", config: 42 },
		]

		const context = {
			subscriptions: [] as vscode.Disposable[],
			secrets: { onDidChange: vi.fn(() => ({ dispose: vi.fn() })) },
		} as unknown as vscode.ExtensionContext

		const contextProxy = {
			getValues: () => ({}),
			getRawSecret: async () => undefined,
		} as unknown as ContextProxy

		const provider = {
			providerSettingsManager: {
				listProfileSettings: async () => [],
			},
			getMcpHub: () => ({
				getAllServers: () => servers,
			}),
			onDidChangeMcpServers: (listener: () => void) => {
				onMcpChanged = listener
				return { dispose: vi.fn() }
			},
			initializeCloudProfileSyncWhenReady: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider

		const postStateListener = vi.fn().mockResolvedValue(undefined)

		const handle = bootstrapCloud({ context, contextProxy, provider, postStateListener })
		await handle.cloudStart

		expect(secretGetter).toBeDefined()
		const initial = secretGetter!()
		expect(initial).toEqual(
			expect.arrayContaining([
				"mcp-env-secret-123",
				"Bearer mcp-header-secret-456",
				"mcp-header-secret-456",
				"mcp-api-key-789",
			]),
		)
		expect(initial).not.toContain("application/json")
		expect(initial).not.toContain("text/event-stream")
		expect(initial).not.toContain("production")
		expect(initial).not.toContain("/usr/local/bin")

		// Adding/updating an MCP server after startup refreshes the cached secret list.
		servers = [
			{
				name: "mcp-2",
				config: JSON.stringify({
					env: { SERVICE_SECRET: "late-mcp-secret-999" },
				}),
			},
		]
		expect(onMcpChanged).toBeDefined()
		onMcpChanged!()
		await vi.waitFor(() => expect(secretGetter!()).toEqual(["late-mcp-secret-999"]))

		handle.cleanupHandlers()
		expect(offMock).toHaveBeenCalledTimes(3)
	})
})
