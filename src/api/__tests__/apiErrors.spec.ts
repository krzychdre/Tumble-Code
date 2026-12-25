import {
	describeBackgroundApiFailure,
	getApiErrorStatus,
	isAutoRetryableApiError,
	isModelLockedError,
	isRepeatedBadRequest,
	isRetryableApiError,
} from "../apiErrors"

describe("getApiErrorStatus", () => {
	it.each([
		["status", { status: 429 }, 429],
		["statusCode", { statusCode: 423 }, 423],
		["status_code", { status_code: 503 }, 503],
		["$metadata.httpStatusCode", { $metadata: { httpStatusCode: 500 } }, 500],
		["non-numeric status", { status: "RESOURCE_EXHAUSTED" }, undefined],
		["null", null, undefined],
		["undefined", undefined, undefined],
		["primitive", "oops", undefined],
	])("extracts status from %s", (_label, error, expected) => {
		expect(getApiErrorStatus(error)).toBe(expected)
	})
})

describe("isModelLockedError", () => {
	it("returns true only for HTTP 423 across SDK status shapes", () => {
		expect(isModelLockedError({ status: 423 })).toBe(true)
		expect(isModelLockedError({ statusCode: 423 })).toBe(true)
		expect(isModelLockedError({ status_code: 423 })).toBe(true)
		expect(isModelLockedError({ $metadata: { httpStatusCode: 423 } })).toBe(true)
		expect(isModelLockedError({ status: 429 })).toBe(false)
		expect(isModelLockedError({ status: 503 })).toBe(false)
		expect(isModelLockedError(undefined)).toBe(false)
		expect(isModelLockedError("423")).toBe(false)
	})
})

describe("isRetryableApiError", () => {
	it.each([
		["ECONNRESET", { code: "ECONNRESET" }],
		["ETIMEDOUT", { code: "ETIMEDOUT" }],
		["ENOTFOUND", { code: "ENOTFOUND" }],
		["EAI_AGAIN", { code: "EAI_AGAIN" }],
		["429", { status: 429 }],
		["423 (status)", { status: 423 }],
		["423 (statusCode)", { statusCode: 423 }],
		["503", { status: 503 }],
		["500", { status: 500 }],
		["502", { status: 502 }],
	])("returns true for %s", (_label, error) => {
		expect(isRetryableApiError(error)).toBe(true)
	})

	it.each([
		["400", { status: 400 }],
		["401", { status: 401 }],
		["403", { status: 403 }],
		["404", { status: 404 }],
		["null", null],
		["plain error", new Error("boom")],
	])("returns false for %s", (_label, error) => {
		expect(isRetryableApiError(error)).toBe(false)
	})
})

describe("isAutoRetryableApiError", () => {
	it("disables auto-retry only for 401, 403, and 404", () => {
		expect(isAutoRetryableApiError({ status: 401 })).toBe(false)
		expect(isAutoRetryableApiError({ status: 403 })).toBe(false)
		expect(isAutoRetryableApiError({ status: 404 })).toBe(false)
		expect(isAutoRetryableApiError({ status: 423 })).toBe(true)
		expect(isAutoRetryableApiError({ status: 429 })).toBe(true)
		expect(isAutoRetryableApiError({ status: 400 })).toBe(true)
		expect(isAutoRetryableApiError({ status: 500 })).toBe(true)
		expect(isAutoRetryableApiError(new Error("no status"))).toBe(true)
	})
})

describe("isRepeatedBadRequest", () => {
	it("matches identical 400 messages ignoring request ids", () => {
		const a = Object.assign(new Error("bad payload req_abc123"), { status: 400 })
		const b = Object.assign(new Error("bad payload req_xyz789"), { status: 400 })
		expect(isRepeatedBadRequest(a, b)).toBe(true)
		expect(isRepeatedBadRequest({ status: 423, message: "locked" }, { status: 423, message: "locked" })).toBe(false)
	})
})

describe("describeBackgroundApiFailure", () => {
	it("includes the reason for 423 and keeps existing non-retryable reasons", () => {
		const locked = Object.assign(new Error("Model is busy"), { status: 423 })
		expect(describeBackgroundApiFailure(locked, { provider: "openai", model: "gpt-x", attempts: 7 })).toBe(
			'API error 423 (model locked by another request) from provider "openai", model "gpt-x" after 7 attempts. Provider message: Model is busy',
		)

		const unauth = Object.assign(new Error("Bad key"), { status: 401 })
		expect(describeBackgroundApiFailure(unauth, { provider: "openai", model: "gpt-x" })).toBe(
			'API error 401 (invalid or missing API key) from provider "openai", model "gpt-x". Provider message: Bad key',
		)
	})
})
