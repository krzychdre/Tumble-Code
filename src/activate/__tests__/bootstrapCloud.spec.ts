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

	it("wires MCP server env and header secrets from server.config into CloudSecretValues", async () => {
		let secretGetter: (() => readonly string[]) | undefined
		createInstanceMock.mockImplementation(async (_ctx: unknown, getSecrets: () => readonly string[]) => {
			secretGetter = getSecrets
			return { telemetryClient: undefined }
		})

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
				getAllServers: () => [
					{
						name: "mcp-1",
						config: JSON.stringify({
							env: { API_TOKEN: "mcp-env-secret-123" },
							headers: { Authorization: "Bearer mcp-header-secret-456" },
						}),
					},
					{ name: "mcp-bad-json", config: "{not valid json" },
				],
			}),
			initializeCloudProfileSyncWhenReady: vi.fn().mockResolvedValue(undefined),
		} as unknown as ClineProvider

		const postStateListener = vi.fn().mockResolvedValue(undefined)

		const handle = bootstrapCloud({ context, contextProxy, provider, postStateListener })
		await handle.cloudStart

		expect(secretGetter).toBeDefined()
		expect(secretGetter!()).toEqual(expect.arrayContaining(["mcp-env-secret-123", "Bearer mcp-header-secret-456"]))

		handle.cleanupHandlers()
		expect(offMock).toHaveBeenCalledTimes(3)
	})
})
