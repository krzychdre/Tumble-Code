// npx vitest run api/providers/__tests__/openai-codex.spec.ts

import { openAiCodexModels } from "@tumble-code/types"
import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import { OpenAiCodexHandler } from "../openai-codex"
import { openAiCodexOAuthManager } from "../../../integrations/openai-codex/oauth"

vitest.mock("@tumble-code/telemetry", () => ({
	TelemetryService: { instance: { captureException: vitest.fn() } },
}))

describe("OpenAiCodexHandler.getModel", () => {
	// Windows and default efforts from the Codex model catalog; the response reserve stays at 20%
	// of the window (the Codex backend rejects max_output_tokens) so auto-condense doesn't fire early.
	it.each([
		["gpt-6.2-sol", 500_000, 100_000, "low"],
		["gpt-6.1-sol", 500_000, 100_000, "low"],
		["gpt-6.1-terra", 500_000, 100_000, "low"],
		["gpt-6.3-astra", 272_000, 54_400, "low"],
		["gpt-6.2-astra", 272_000, 54_400, "low"],
		["gpt-6-astra", 272_000, 54_400, "low"],
		["gpt-6-sol", 272_000, 54_400, "medium"],
		["gpt-6-luna", 272_000, 54_400, "medium"],
		["gpt-5.6-sol", 272_000, 54_400, "low"],
		["gpt-5.6-terra", 272_000, 54_400, "medium"],
		["gpt-5.6-luna", 272_000, 54_400, "medium"],
	])(
		"runs %s on a %i subscription window with reasoning required",
		(apiModelId, contextWindow, maxTokens, reasoningEffort) => {
			const handler = new OpenAiCodexHandler({ apiModelId })
			const model = handler.getModel()

			expect(model.id).toBe(apiModelId)
			expect(model.info).toMatchObject({
				contextWindow,
				maxTokens,
				supportsImages: true,
				// Codex offers no `none` level.
				supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
				requiredReasoningEffort: true,
				reasoningEffort,
			})
		},
	)

	it("should expose only the current ChatGPT subscription model catalog", () => {
		expect(Object.keys(openAiCodexModels)).toEqual([
			"gpt-6.2-sol",
			"gpt-6.3-astra",
			"gpt-6.2-astra",
			"gpt-6.1-sol",
			"gpt-6.1-terra",
			"gpt-6-astra",
			"gpt-6-sol",
			"gpt-6-luna",
			"gpt-5.6-sol",
			"gpt-5.6-terra",
			"gpt-5.6-luna",
		])
	})

	it("keeps an unknown model id instead of substituting the default (owner decision 5)", () => {
		const handler = new OpenAiCodexHandler({ apiModelId: "not-a-real-model" })
		const model = handler.getModel()

		expect(model.id).toBe("not-a-real-model")
		expect(model.info.contextWindow).toBe(new OpenAiCodexHandler({}).getModel().info.contextWindow)
	})
})

describe("OpenAiCodexHandler usage", () => {
	afterEach(() => {
		vitest.restoreAllMocks()
	})

	// GPT-5.6 reports the tokens it wrote to the prompt cache only in
	// usage.input_tokens_details.cache_write_tokens. OpenAI Native reads them (7be31a426);
	// the Codex copy of the usage code did not (D4 in the refactor plan).
	it("reports GPT-5.6 cache writes from input_tokens_details", async () => {
		vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token")
		const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-sol" })
		Reflect.set(handler, "client", {
			responses: {
				create: vitest.fn().mockResolvedValue({
					async *[Symbol.asyncIterator]() {
						yield {
							type: "response.completed",
							response: {
								id: "r1",
								status: "completed",
								output: [],
								usage: {
									input_tokens: 10000,
									input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 3000 },
									output_tokens: 500,
								},
							},
						}
					},
				}),
			},
		})

		const usage = []
		for await (const chunk of handler.createMessage("system", [{ role: "user", content: "Hi" }])) {
			if (chunk.type === "usage") usage.push(chunk)
		}

		expect(usage).toEqual([
			{
				type: "usage",
				inputTokens: 10000,
				outputTokens: 500,
				cacheWriteTokens: 3000,
				cacheReadTokens: 2000,
				totalCost: 0,
			},
		])
	})
})

describe("OpenAiCodexHandler.completePrompt", () => {
	function asyncStreamFrom(events: unknown[]) {
		return {
			async *[Symbol.asyncIterator]() {
				for (const event of events) {
					yield event
				}
			},
		}
	}

	function sseResponse(events: unknown[]) {
		return {
			ok: true,
			body: new ReadableStream({
				start(controller) {
					for (const event of events) {
						controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
					}
					controller.close()
				},
			}),
		}
	}

	function createHandler(options: Partial<ApiHandlerOptions> = {}) {
		const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-sol", ...options })
		vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token")
		// The Codex endpoint answers a non-streaming request with this error.
		vitest.stubGlobal(
			"fetch",
			vitest.fn().mockResolvedValue({
				ok: false,
				status: 400,
				text: vitest.fn().mockResolvedValue('{"detail":"Stream must be set to true"}'),
			}),
		)
		return handler
	}

	function injectStream(handler: OpenAiCodexHandler, events: unknown[]) {
		const create = vitest.fn().mockResolvedValue(asyncStreamFrom(events))
		Reflect.set(handler, "client", { responses: { create } })
		return create
	}

	afterEach(() => {
		vitest.restoreAllMocks()
		vitest.unstubAllGlobals()
	})

	it("sends a streaming request and joins the text deltas", async () => {
		const handler = createHandler()
		const create = injectStream(handler, [
			{ type: "response.output_text.delta", delta: "feat: " },
			{ type: "response.output_text.delta", delta: "add commit messages" },
			{ type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
		])

		await expect(handler.completePrompt("Hello")).resolves.toBe("feat: add commit messages")
		// No system prompt: neither a developer message nor `instructions`.
		const body = create.mock.calls[0][0]
		// Like the Codex CLI, the request asks for the encrypted reasoning.
		expect(body).toMatchObject({
			stream: true,
			input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
			include: ["reasoning.encrypted_content"],
		})
		expect(body).not.toHaveProperty("instructions")
	})

	it.each([
		// Codex CLI's default (models.json `default_verbosity`), unless the user picked a level.
		["gpt-5.6-sol", {}, "low"],
		["gpt-6.2-sol", { verbosity: "high" }, "high"],
	] as const)("sends %s the text verbosity %o asks for", async (apiModelId, options, verbosity) => {
		const handler = createHandler({ apiModelId, ...options })
		const create = injectStream(handler, [
			{ type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
		])

		await handler.completePrompt("Hello")
		expect(create.mock.calls[0][0].text).toEqual({ verbosity })
	})

	it("omits reasoning from the completion", async () => {
		const handler = createHandler()
		injectStream(handler, [
			{ type: "response.reasoning_summary_text.delta", delta: "Thinking about the diff" },
			{ type: "response.output_text.delta", delta: "fix: correct the parser" },
			{ type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
		])

		await expect(handler.completePrompt("Hello")).resolves.toBe("fix: correct the parser")
	})

	it("reports the usage of the streamed response", async () => {
		const handler = createHandler()
		injectStream(handler, [
			{ type: "response.output_text.delta", delta: "chore: tidy" },
			{
				type: "response.completed",
				response: {
					id: "r1",
					status: "completed",
					output: [],
					usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 } },
				},
			},
		])

		await expect(handler.completePromptWithUsage("Hello")).resolves.toEqual({
			text: "chore: tidy",
			usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 4 },
		})
	})

	// A refusal is streamed as text so the chat can show it, but it is not an answer: the
	// prompt enhancer would paste "[Refusal] ..." into the input box.
	it("omits refusals but keeps the answer text", async () => {
		const handler = createHandler()
		injectStream(handler, [
			{ type: "response.output_text.delta", delta: "docs: update the readme" },
			{ type: "response.refusal.delta", delta: "I cannot help with the rest." },
			{ type: "response.completed", response: { id: "r1", status: "completed", output: [] } },
		])

		await expect(handler.completePrompt("Hello")).resolves.toBe("docs: update the readme")
	})

	it("omits refusals streamed over the SSE fallback", async () => {
		const handler = createHandler()
		Reflect.set(handler, "client", {
			responses: { create: vitest.fn().mockRejectedValue(new Error("SDK unavailable")) },
		})
		vitest.stubGlobal(
			"fetch",
			vitest
				.fn()
				.mockResolvedValue(
					sseResponse([{ type: "response.refusal.delta", delta: "I cannot help with that." }]),
				),
		)

		await expect(handler.completePrompt("Hello")).resolves.toBe("")
	})

	it("retries once with a refreshed token when the first attempt is unauthorized", async () => {
		const handler = createHandler()
		const refresh = vitest
			.spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken")
			.mockResolvedValue("fresh-token")
		Reflect.set(handler, "client", {
			responses: { create: vitest.fn().mockRejectedValue(new Error("SDK unavailable")) },
		})
		const mockFetch = vitest
			.fn()
			.mockResolvedValueOnce({
				ok: false,
				status: 401,
				text: vitest.fn().mockResolvedValue('{"error":{"message":"Codex API invalid token"}}'),
			})
			.mockResolvedValueOnce(sseResponse([{ type: "response.output_text.delta", delta: "docs: update" }]))
		vitest.stubGlobal("fetch", mockFetch)

		await expect(handler.completePrompt("Hello")).resolves.toBe("docs: update")
		expect(refresh).toHaveBeenCalled()
		expect(mockFetch).toHaveBeenCalledTimes(2)
	})

	// Once the SDK stream has emitted, the service has accepted the request and its output is
	// already with the caller. Replaying it (over SSE or after a token refresh) would append a
	// second generation to the first.
	it("does not replay the request when the SDK stream fails after emitting", async () => {
		const handler = createHandler()
		const refresh = vitest
			.spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken")
			.mockResolvedValue("fresh-token")
		const create = vitest.fn().mockResolvedValue(
			(async function* () {
				yield { type: "response.output_text.delta", delta: "feat: add" }
				throw new Error("401 unauthorized mid-stream")
			})(),
		)
		Reflect.set(handler, "client", { responses: { create } })
		const mockFetch = vitest.fn().mockResolvedValue(sseResponse([]))
		vitest.stubGlobal("fetch", mockFetch)

		await expect(handler.completePrompt("Hello")).rejects.toThrow("errors.openAiCodex.completionError")
		expect(mockFetch).not.toHaveBeenCalled()
		expect(refresh).not.toHaveBeenCalled()
		expect(create).toHaveBeenCalledTimes(1)
	})

	it("does not replay a chat request when the SDK stream fails after emitting", async () => {
		const handler = createHandler()
		Reflect.set(handler, "client", {
			responses: {
				create: vitest.fn().mockResolvedValue(
					(async function* () {
						yield { type: "response.output_text.delta", delta: "Hello" }
						throw new Error("stream broke")
					})(),
				),
			},
		})
		const mockFetch = vitest
			.fn()
			.mockResolvedValue(sseResponse([{ type: "response.output_text.delta", delta: "Hello again" }]))
		vitest.stubGlobal("fetch", mockFetch)

		const texts: string[] = []
		await expect(
			(async () => {
				for await (const chunk of handler.createMessage("system", [{ role: "user", content: "Hi" }])) {
					if (chunk.type === "text") texts.push(chunk.text)
				}
			})(),
		).rejects.toThrow("stream broke")
		expect(texts).toEqual(["Hello"])
		expect(mockFetch).not.toHaveBeenCalled()
	})
})

// The real openai SDK runs; only the network (fetch) and the stored sign-in are replaced.
describe("OpenAiCodexHandler on ChatGPT plan usage", () => {
	let fetchMock: ReturnType<typeof vitest.fn>

	beforeEach(() => {
		fetchMock = vitest.fn()
		vitest.stubGlobal("fetch", fetchMock)
		vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("plan-token")
		vitest.spyOn(openAiCodexOAuthManager, "forceRefreshAccessToken").mockResolvedValue("plan-token")
	})

	afterEach(() => {
		vitest.restoreAllMocks()
		vitest.unstubAllGlobals()
	})

	function sse(events: Array<Record<string, unknown>>) {
		const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
	}

	const completed = { type: "response.completed", response: { id: "r1", status: "completed", output: [] } }

	async function run(options: Partial<ApiHandlerOptions> = {}) {
		const handler = new OpenAiCodexHandler({ apiModelId: "gpt-6.2-sol", ...options })
		const texts: string[] = []
		for await (const chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hi" }], {
			taskId: "task-1",
		})) {
			if (chunk.type === "text") texts.push(chunk.text)
		}
		return texts
	}

	it("streams from POST https://api.openai.com/v1/responses with the bearer token and the preview's body", async () => {
		fetchMock.mockResolvedValue(sse([{ type: "response.output_text.delta", delta: "Hello" }, completed]))

		await expect(run({ modelTemperature: 0.7, reasoningEffort: "high" })).resolves.toEqual(["Hello"])

		const [url, init] = fetchMock.mock.calls[0]!
		const headers = new Headers(init.headers)
		const body = JSON.parse(init.body)
		expect(url).toBe("https://api.openai.com/v1/responses")
		expect(init.method).toBe("POST")
		expect(headers.get("authorization")).toBe("Bearer plan-token")
		expect(headers.has("chatgpt-account-id")).toBe(false)
		expect(body).toMatchObject({
			model: "gpt-6.2-sol",
			stream: true,
			store: false,
			input: [
				{ role: "developer", content: [{ type: "input_text", text: "system prompt" }] },
				{ role: "user", content: [{ type: "input_text", text: "Hi" }] },
			],
			reasoning: { effort: "high", summary: "auto" },
		})
		for (const field of [
			"max_output_tokens",
			"temperature",
			"metadata",
			"prompt_cache_retention",
			"previous_response_id",
			"instructions",
		]) {
			expect(body).not.toHaveProperty(field)
		}
	})

	it("does not let the SDK retry a usage-limit answer; the error names the code and the request id", async () => {
		fetchMock.mockResolvedValue(
			Response.json(
				{ error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit", param: null } },
				{ status: 429, headers: { "x-request-id": "req_123" } },
			),
		)

		const error = await run().catch((e: unknown) => e)

		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(error).toMatchObject({
			message:
				"errors.openAiCodex.plan.usageLimitExceeded (subscription_sharing_usage_limit_exceeded, request req_123)",
			status: 429,
		})
	})

	it("names the unsupported part of the request from error.param", async () => {
		fetchMock.mockResolvedValue(
			Response.json(
				{
					error: {
						code: "subscription_sharing_unsupported_capability",
						message: "unsupported",
						param: "tools[0]",
					},
				},
				{ status: 400 },
			),
		)
		const translate = vitest.spyOn(await import("../../../i18n"), "t")

		const error = await run().catch((e: unknown) => e)

		expect(error).toMatchObject({ status: 400 })
		expect((error as Error).message).toContain("(subscription_sharing_unsupported_capability)")
		expect(translate).toHaveBeenCalledWith("common:errors.openAiCodex.plan.unsupportedCapability", {
			param: "tools[0]",
			url: "https://chatgpt.com/settings/usage",
		})
	})

	it("stops on a response.failed event that arrives after streaming began", async () => {
		fetchMock.mockResolvedValue(
			sse([
				{ type: "response.output_text.delta", delta: "partial" },
				{
					type: "response.failed",
					response: {
						id: "r1",
						status: "failed",
						output: [],
						error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" },
					},
				},
			]),
		)

		await expect(run()).rejects.toThrow(
			"errors.openAiCodex.plan.usageLimitExceeded (subscription_sharing_usage_limit_exceeded)",
		)
	})

	it("leaves an error without a documented code as it is", async () => {
		fetchMock.mockResolvedValue(new Response('{"detail":"region not permitted"}', { status: 403 }))

		await expect(run()).rejects.toMatchObject({ status: 403, message: '403 {"detail":"region not permitted"}' })
	})

	it("clears previous turn response metadata when the next turn fails before streaming", async () => {
		const handler = new OpenAiCodexHandler({ apiModelId: "gpt-5.6-sol" })
		fetchMock.mockResolvedValueOnce(
			sse([
				{
					type: "response.completed",
					response: {
						id: "resp_turn1",
						output: [{ type: "reasoning", id: "rs_1", encrypted_content: "enc_1" }],
					},
				},
			]),
		)
		for await (const _chunk of handler.createMessage("sys", [{ role: "user", content: "hi" }])) {
			// drain turn 1
		}
		expect(handler.getResponseId()).toBe("resp_turn1")
		expect(handler.getEncryptedContent()).toEqual({ encrypted_content: "enc_1", id: "rs_1" })

		vitest.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValueOnce(undefined as any)
		await expect(handler.createMessage("sys", [{ role: "user", content: "hi" }]).next()).rejects.toThrow()
		expect(handler.getResponseId()).toBeUndefined()
		expect(handler.getEncryptedContent()).toBeUndefined()
	})
})
