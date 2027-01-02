import { describe, expect, it, vi } from "vitest"

import { createRequestAbortController } from "../request-abort"

describe("createRequestAbortController", () => {
	it("aborts immediately when the task signal is already aborted", () => {
		const task = new AbortController()
		task.abort("already-stopped")

		const { controller, cleanup } = createRequestAbortController(task.signal)

		expect(controller.signal.aborted).toBe(true)
		expect(controller.signal.reason).toBe("already-stopped")
		cleanup()
	})

	it("forwards abort from the task signal to the request controller", () => {
		const task = new AbortController()
		const { controller, cleanup } = createRequestAbortController(task.signal)

		expect(controller.signal.aborted).toBe(false)
		task.abort("stop")
		expect(controller.signal.aborted).toBe(true)
		expect(controller.signal.reason).toBe("stop")
		cleanup()
	})

	it("removes the abort listener from the task signal when cleanup() is called", () => {
		const task = new AbortController()
		const removeSpy = vi.spyOn(task.signal, "removeEventListener")

		const { controller, cleanup } = createRequestAbortController(task.signal)
		cleanup()

		expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function))
		task.abort()
		expect(controller.signal.aborted).toBe(false)
	})

	it("handles missing task signal with a no-op cleanup", () => {
		const { controller, cleanup } = createRequestAbortController()
		expect(controller.signal.aborted).toBe(false)
		cleanup()
		controller.abort()
		expect(controller.signal.aborted).toBe(true)
	})
})
