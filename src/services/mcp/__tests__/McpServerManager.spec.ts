// cd src && ./node_modules/.bin/vitest run services/mcp/__tests__/McpServerManager.spec.ts

import { McpHub, type McpHubProvider } from "../McpHub"
import { McpServerManager } from "../McpServerManager"

vi.mock("../McpHub", () => ({
	McpHub: vi.fn(function () {
		return { waitUntilReady: vi.fn().mockResolvedValue(undefined), dispose: vi.fn().mockResolvedValue(undefined) }
	}),
}))

describe("McpServerManager", () => {
	const provider = {} as McpHubProvider

	afterEach(async () => {
		await McpServerManager.cleanup()
		vi.clearAllMocks()
	})

	it("builds one hub for concurrent callers", async () => {
		const [first, second] = await Promise.all([
			McpServerManager.getInstance(provider),
			McpServerManager.getInstance(provider),
		])

		expect(McpHub).toHaveBeenCalledTimes(1)
		expect(McpHub).toHaveBeenCalledWith(provider)
		expect(first).toBe(second)
		expect(first.waitUntilReady).toHaveBeenCalled()
		expect(await McpServerManager.getInstance(provider)).toBe(first)
	})

	it("cleanup disposes the hub and forgets it", async () => {
		const hub = await McpServerManager.getInstance(provider)

		await McpServerManager.cleanup()

		expect(hub.dispose).toHaveBeenCalled()
		expect(await McpServerManager.getInstance(provider)).not.toBe(hub)
	})

	it("tries again after a hub that failed to start", async () => {
		vi.mocked(McpHub).mockImplementationOnce(function () {
			return { waitUntilReady: vi.fn().mockRejectedValue(new Error("boom")), dispose: vi.fn() } as any
		})

		await expect(McpServerManager.getInstance(provider)).rejects.toThrow("boom")

		await McpServerManager.getInstance(provider)
		expect(McpHub).toHaveBeenCalledTimes(2)
	})

	it("replaces a hub that was disposed outside McpServerManager", async () => {
		const first = await McpServerManager.getInstance(provider)
		;(first as any).disposed = true

		const second = await McpServerManager.getInstance(provider)
		expect(second).not.toBe(first)
		expect(McpHub).toHaveBeenCalledTimes(2)
	})

	it("cleanup waits for and disposes an in-flight initialization", async () => {
		let release!: () => void
		const hub = {
			waitUntilReady: vi.fn(
				() =>
					new Promise<void>((resolve) => {
						release = resolve
					}),
			),
			dispose: vi.fn().mockResolvedValue(undefined),
		}
		vi.mocked(McpHub).mockImplementationOnce(function () {
			return hub as any
		})

		const init = McpServerManager.getInstance(provider)
		const cleaning = McpServerManager.cleanup()
		release()
		await init
		await cleaning

		expect(hub.dispose).toHaveBeenCalledTimes(1)
	})
})
