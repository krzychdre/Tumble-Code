// pnpm --filter @tumble-code/telemetry test src/__tests__/TelemetryService.provider.spec.ts
//
// Regression: activation sets the provider before the cloud client is
// registered (the cloud starts in the background), and the service used to
// drop a provider set while it had no client. The cloud client then sent every
// event without the app properties, its schema rejected all of them, and the
// cloud metrics lost most of the token usage from 2026-09-29 on.

import type { TelemetryClient, TelemetryPropertiesProvider } from "@tumble-code/types"

import { TelemetryService } from "../TelemetryService.js"

const makeClient = (): TelemetryClient => ({
	setProvider: vi.fn(),
	capture: vi.fn(async () => {}),
	captureException: vi.fn(),
	isTelemetryEnabled: vi.fn(() => true),
	shutdown: vi.fn(),
})

const provider = {} as TelemetryPropertiesProvider

describe("TelemetryService provider", () => {
	it("hands a provider set before any client to the client registered later", () => {
		const service = new TelemetryService([])
		service.setProvider(provider)

		const client = makeClient()
		service.register(client)

		expect(client.setProvider).toHaveBeenCalledWith(provider)
	})

	it("passes a provider set later to every registered client", () => {
		const first = makeClient()
		const second = makeClient()
		const service = new TelemetryService([first])
		service.register(second)

		service.setProvider(provider)

		expect(first.setProvider).toHaveBeenCalledWith(provider)
		expect(second.setProvider).toHaveBeenCalledWith(provider)
	})

	it("registers a client without a provider when none was set", () => {
		const client = makeClient()
		new TelemetryService([]).register(client)

		expect(client.setProvider).not.toHaveBeenCalled()
	})
})

describe("TelemetryService lifecycle", () => {
	afterEach(() => {
		TelemetryService.resetInstance()
	})

	it("reports whether a singleton instance exists", () => {
		TelemetryService.resetInstance()
		expect(TelemetryService.hasInstance()).toBe(false)

		TelemetryService.createInstance()
		expect(TelemetryService.hasInstance()).toBe(true)

		TelemetryService.resetInstance()
		expect(TelemetryService.hasInstance()).toBe(false)
	})

	it("awaits shutdown on all registered clients", async () => {
		let resolved = 0
		const makeAsyncClient = (): TelemetryClient => ({
			...makeClient(),
			shutdown: vi.fn(
				() =>
					new Promise<void>((resolve) => {
						setTimeout(() => {
							resolved++
							resolve()
						}, 10)
					}),
			),
		})

		const first = makeAsyncClient()
		const second = makeAsyncClient()
		const service = new TelemetryService([first, second])

		await service.shutdown()

		expect(first.shutdown).toHaveBeenCalledTimes(1)
		expect(second.shutdown).toHaveBeenCalledTimes(1)
		expect(resolved).toBe(2)
	})

	it("resolves even when a client shutdown rejects or throws", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			const failingAsync: TelemetryClient = {
				...makeClient(),
				shutdown: vi.fn().mockRejectedValue(new Error("async boom")),
			}
			const failingSync: TelemetryClient = {
				...makeClient(),
				shutdown: vi.fn(() => {
					throw new Error("sync boom")
				}),
			}
			const healthy: TelemetryClient = {
				...makeClient(),
				shutdown: vi.fn().mockResolvedValue(undefined),
			}

			const service = new TelemetryService([failingAsync, failingSync, healthy])
			await expect(service.shutdown()).resolves.toBeUndefined()

			expect(failingAsync.shutdown).toHaveBeenCalledTimes(1)
			expect(failingSync.shutdown).toHaveBeenCalledTimes(1)
			expect(healthy.shutdown).toHaveBeenCalledTimes(1)
			expect(errorSpy).toHaveBeenCalledTimes(2)
		} finally {
			errorSpy.mockRestore()
		}
	})

	it("isolates throwing clients in captureEvent and captureException so remaining clients still receive calls", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			const throwingSync: TelemetryClient = {
				...makeClient(),
				capture: vi.fn(() => {
					throw new Error("sync capture boom")
				}),
				captureException: vi.fn(() => {
					throw new Error("sync exception boom")
				}),
			}
			const rejectingAsync: TelemetryClient = {
				...makeClient(),
				capture: vi.fn().mockRejectedValue(new Error("async capture boom")),
				captureException: vi.fn().mockRejectedValue(new Error("async exception boom")),
			}
			const healthy = makeClient()
			const service = new TelemetryService([throwingSync, rejectingAsync, healthy])

			expect(() => service.captureEvent("test" as never, { a: 1 })).not.toThrow()
			expect(() => service.captureException(new Error("oops"), { b: 2 })).not.toThrow()
			await Promise.resolve()

			expect(healthy.capture).toHaveBeenCalledTimes(1)
			expect(healthy.captureException).toHaveBeenCalledTimes(1)
			expect(errorSpy).toHaveBeenCalled()
		} finally {
			errorSpy.mockRestore()
		}
	})
})
