import { UNATTENDED_MAX_API_RETRIES } from "@tumble-code/core"
import { extractGoogleRetryDelaySeconds, isRateLimitError, RetryHandler } from "../RetryHandler"
import type { RetryHandlerAccess } from "../RetryHandler"
import type { TaskAskSay } from "../TaskAskSay"
import type { ClineProvider } from "../../webview/ClineProvider"

/**
 * S6 round 3 characterization: RetryHandler reads caught errors of any shape
 * (`status`, `message`, Google's `errorDetails` RetryInfo). These tests pin
 * what it does with each shape so the `error: any` -> `unknown` change cannot
 * move it.
 */

function makeHandler(overrides: Partial<RetryHandlerAccess> = {}) {
	const say = vi.fn().mockResolvedValue(undefined)
	const ask = vi.fn().mockResolvedValue({ response: "noButtonClicked" })
	const provider = { getState: async () => undefined } as unknown as ClineProvider
	const access: RetryHandlerAccess = {
		taskId: "test-task",
		instanceId: "test-instance",
		abort: false,
		isBackground: false,
		apiConfiguration: { apiProvider: "anthropic" },
		api: { getModel: () => ({ id: "test-model" }) } as unknown as RetryHandlerAccess["api"],
		contextManager: {
			handleContextWindowExceededError: vi.fn().mockResolvedValue(undefined),
		} as unknown as RetryHandlerAccess["contextManager"],
		providerRef: new WeakRef(provider),
		askSay: { say, ask } as unknown as TaskAskSay,
		abortTask: vi.fn().mockResolvedValue(undefined),
		...overrides,
	}
	return { handler: new RetryHandler(access), access, say, ask }
}

const retryInfo = (retryDelay: unknown) => ({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay })

describe("RetryHandler.buildErrorHeaderText", () => {
	const { handler } = makeHandler()

	it.each([
		["status and message", { status: 500, message: "boom" }, "500\nboom\n"],
		["status without message", { status: 503 }, "503\nUnknown error\n"],
		["message only", new Error("plain"), "plain\n"],
		["neither", {}, "Unknown error\n"],
		["undefined", undefined, "Unknown error\n"],
		["null", null, "Unknown error\n"],
		["a string", "text error", "Unknown error\n"],
	])("%s", (_label, error, expected) => {
		expect(handler.buildErrorHeaderText(error)).toBe(expected)
	})
})

describe("RetryHandler.calculateBackoffDelay RetryInfo", () => {
	const { handler } = makeHandler()
	const state = { requestDelaySeconds: 5 }

	it("a 429 with a RetryInfo of 30s waits 31 s", () => {
		expect(handler.calculateBackoffDelay(0, { status: 429, errorDetails: [retryInfo("30s")] }, state)).toBe(31)
	})

	it("ignores the RetryInfo when the status is not 429", () => {
		expect(handler.calculateBackoffDelay(0, { status: 500, errorDetails: [retryInfo("30s")] }, state)).toBe(5)
	})

	it("rounds fractional RetryInfo seconds up and adds 1 s, and ignores non-string values", () => {
		expect(handler.calculateBackoffDelay(0, { status: 429, errorDetails: [retryInfo("1.5s")] }, state)).toBe(3)
		expect(handler.calculateBackoffDelay(0, { status: 429, errorDetails: [retryInfo("30.0s")] }, state)).toBe(31)
		expect(handler.calculateBackoffDelay(0, { status: 429, errorDetails: [retryInfo(30)] }, state)).toBe(5)
		expect(handler.calculateBackoffDelay(0, { status: 429, errorDetails: [retryInfo("invalid")] }, state)).toBe(5)
	})

	it("keeps the exponential delay for a 429 without errorDetails, and for other detail types", () => {
		expect(handler.calculateBackoffDelay(1, { status: 429 }, state)).toBe(10)
		expect(handler.calculateBackoffDelay(0, { status: 429, errorDetails: [{ "@type": "other" }] }, state)).toBe(5)
	})

	it("recognizes 429 from any SDK status field (statusCode, status_code, $metadata.httpStatusCode)", () => {
		expect(handler.calculateBackoffDelay(0, { statusCode: 429, errorDetails: [retryInfo("30s")] }, state)).toBe(31)
		expect(handler.calculateBackoffDelay(0, { status_code: 429, errorDetails: [retryInfo("20s")] }, state)).toBe(21)
		expect(
			handler.calculateBackoffDelay(
				0,
				{ $metadata: { httpStatusCode: 429 }, errorDetails: [retryInfo("12s")] },
				state,
			),
		).toBe(13)
	})

	it("extracts RetryInfo from JSON embedded in error.message (G3)", () => {
		const nestedJson = JSON.stringify({ error: { details: [retryInfo("14.2s")] } })
		expect(handler.calculateBackoffDelay(0, { status: 429, message: nestedJson }, state)).toBe(16)

		const wrappedJson = `GoogleGenAI error: ${JSON.stringify({ details: [retryInfo("25s")] })} (request failed)`
		expect(handler.calculateBackoffDelay(0, { status: 429, message: wrappedJson }, state)).toBe(26)

		const malformed = { status: 429, message: "not json { broken: true" }
		expect(handler.calculateBackoffDelay(0, malformed, state)).toBe(5)
	})

	it("prefers errorDetails over JSON embedded in error.message", () => {
		const error = {
			status: 429,
			errorDetails: [retryInfo("10s")],
			message: JSON.stringify({ error: { details: [retryInfo("99s")] } }),
		}
		expect(extractGoogleRetryDelaySeconds(error)).toBe(11)
		expect(handler.calculateBackoffDelay(0, error, state)).toBe(11)
	})

	it("falls back to error.message when errorDetails has no valid RetryInfo", () => {
		const error = {
			status: 429,
			errorDetails: [retryInfo("not-a-delay")],
			message: JSON.stringify({ error: { details: [retryInfo("7.1s")] } }),
		}
		expect(extractGoogleRetryDelaySeconds(error)).toBe(9)
	})
})

describe("extractGoogleRetryDelaySeconds", () => {
	it.each([
		["null", null],
		["undefined", undefined],
		["string", "429 error"],
		["number", 429],
		["empty object", {}],
		["non-array errorDetails", { errorDetails: "bad" }],
		["null entry inside errorDetails", { errorDetails: [null, retryInfo("4s")] }],
		["malformed json message", { message: "{bad json}" }],
		["json primitive message", { message: "123" }],
		["json null message", { message: "null" }],
		["negative delay", { errorDetails: [retryInfo("-5s")] }],
		["missing s suffix", { errorDetails: [retryInfo("30")] }],
	])("handles %s without throwing", (_label, input) => {
		const expected = _label === "null entry inside errorDetails" ? 5 : undefined
		expect(extractGoogleRetryDelaySeconds(input)).toBe(expected)
	})
})

describe("HTTP 423 model locked handling (C5)", () => {
	it("enforces a 10 s minimum backoff floor across status shapes", () => {
		const { handler } = makeHandler()
		expect(handler.calculateBackoffDelay(0, { status: 423 }, { requestDelaySeconds: 5 })).toBe(10)
		expect(handler.calculateBackoffDelay(0, { statusCode: 423 }, { requestDelaySeconds: 2 })).toBe(10)
		expect(handler.calculateBackoffDelay(0, { status_code: 423 }, { requestDelaySeconds: 0 })).toBe(10)
		expect(
			handler.calculateBackoffDelay(0, { $metadata: { httpStatusCode: 423 } }, { requestDelaySeconds: 5 }),
		).toBe(10)
	})

	it("keeps exponential backoff when it exceeds the 10 s floor", () => {
		const { handler } = makeHandler()
		expect(handler.calculateBackoffDelay(2, { status: 423 }, { requestDelaySeconds: 5 })).toBe(20)
	})

	it("does not treat 423 as an infinite-retry rate limit error in background tasks", async () => {
		expect(isRateLimitError({ status: 429 })).toBe(true)
		expect(isRateLimitError({ status: 423 })).toBe(false)

		const abortTask = vi.fn().mockResolvedValue(undefined)
		const { handler, access } = makeHandler({ isBackground: true, abortTask })
		const retryRequest = vi.fn()
		const error = Object.assign(new Error("model is locked"), { status: 423 })

		const it = handler.handleApiRequestError(
			error,
			UNATTENDED_MAX_API_RETRIES,
			true,
			{} as AsyncIterator<unknown>,
			0,
			undefined,
			retryRequest,
		)
		await expect(it.next()).rejects.toThrow("gave up after")
		expect(retryRequest).not.toHaveBeenCalled()

		// Confirm stream-error terminal check records the 423 reason line
		const ended = await handler.endTaskOnTerminalStreamError(error, UNATTENDED_MAX_API_RETRIES, 0, undefined)
		expect(ended).toBe("ended")
		expect(abortTask).toHaveBeenCalledTimes(1)
		expect(access.apiFailureMessage).toContain("API error 423 (model locked by another request)")
	})
})

describe("RetryHandler.handleApiRequestError api_req_failed text", () => {
	async function askedText(error: unknown) {
		const { handler, ask } = makeHandler()
		const retryRequest = vi.fn()
		const it = handler.handleApiRequestError(
			error,
			0,
			false,
			{} as AsyncIterator<unknown>,
			0,
			undefined,
			retryRequest,
		)
		await expect(it.next()).rejects.toThrow()
		expect(retryRequest).not.toHaveBeenCalled()
		return ask.mock.calls[0][1]
	}

	it("shows the error message when there is one", async () => {
		expect(await askedText(Object.assign(new Error("bad request"), { status: 400 }))).toBe("bad request")
	})

	it("shows the serialized error when there is no message", async () => {
		expect(await askedText({ status: 400, detail: "x" })).toBe(
			JSON.stringify({ status: 400, detail: "x" }, null, 2),
		)
	})

	it("shows a thrown string as its JSON string", async () => {
		expect(await askedText("upstream said no")).toBe('"upstream said no"')
	})
})
