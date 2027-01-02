/**
 * The abort controller of one provider request, tied to the task's signal.
 *
 * The task passes the signal of its per-request controller in the request metadata
 * (`ApiHandlerCreateMessageMetadata.signal`); Stop aborts it. Handlers that also keep a
 * controller of their own (so that `cancelRequest()` can abort it) create it here, so the
 * SDK call gets one signal that fires for either reason. Call `cleanup()` in `finally` to
 * remove the abort listener from `taskSignal` even when the request succeeds without aborting;
 * the link is also dropped when this controller aborts first.
 */
export interface RequestAbortHandle {
	controller: AbortController
	cleanup: () => void
}

export function createRequestAbortController(taskSignal?: AbortSignal): RequestAbortHandle {
	const controller = new AbortController()
	if (!taskSignal) {
		return { controller, cleanup: () => {} }
	}
	if (taskSignal.aborted) {
		controller.abort(taskSignal.reason)
		return { controller, cleanup: () => {} }
	}

	const onTaskAbort = () => controller.abort(taskSignal.reason)
	const cleanup = () => {
		taskSignal.removeEventListener("abort", onTaskAbort)
		controller.signal.removeEventListener("abort", cleanup)
	}
	taskSignal.addEventListener("abort", onTaskAbort, { once: true })
	controller.signal.addEventListener("abort", cleanup, { once: true })
	return { controller, cleanup }
}
