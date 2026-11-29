// What the Qwen Code (Alibaba Coding Plan) handler puts on the wire. The global `fetch`
// is the only stub; the OpenAI SDK runs for real.
// https://www.alibabacloud.com/help/en/model-studio/coding-plan
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import { QwenCodeHandler } from "../qwen-code"

type Sent = { url: string; body: Record<string, unknown>; headers: Headers }

const sse = (events: object[]) =>
	new Response([...events.map((e) => `data: ${JSON.stringify(e)}\n\n`), "data: [DONE]\n\n"].join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	})

const completion = () =>
	new Response(
		JSON.stringify({
			id: "1",
			object: "chat.completion",
			choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	)

describe("QwenCodeHandler on the wire", () => {
	let sent: Sent[]

	beforeEach(() => {
		sent = []
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: unknown, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body))
				sent.push({
					url: String(url instanceof Request ? url.url : url),
					body,
					headers: new Headers(init?.headers),
				})
				return body.stream
					? sse([{ id: "1", choices: [{ index: 0, delta: { content: "ok" } }] }])
					: completion()
			}),
		)
	})

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	const handler = (options: ApiHandlerOptions = {}) =>
		new QwenCodeHandler({ qwenCodeApiKey: "sk-sp-test", ...options })

	const stream = async (options: ApiHandlerOptions = {}) => {
		for await (const _chunk of handler(options).createMessage("system", [{ role: "user", content: "hi" }])) {
			// drain
		}
		return sent[0]
	}

	it("posts to the international Coding Plan endpoint with the key as a bearer token and the default model", async () => {
		const request = await stream()

		expect(request.url).toBe("https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions")
		expect(request.headers.get("authorization")).toBe("Bearer sk-sp-test")
		expect(request.body.model).toBe("qwen3.5-plus")
	})

	it("posts to the China endpoint when it is picked", async () => {
		const request = await stream({ qwenCodeBaseUrl: "https://coding.dashscope.aliyuncs.com/v1" })

		expect(request.url).toBe("https://coding.dashscope.aliyuncs.com/v1/chat/completions")
	})

	// The hybrid thinking models get the reasoning checkbox both ways (the server default differs per
	// model: on for Qwen and GLM-5, off for Kimi K2.5); MiniMax-M2.5 always thinks and takes no switch.
	it.each([
		["qwen3.7-plus", true, true],
		["qwen3.5-plus", undefined, false],
		["glm-5", false, false],
		["kimi-k2.5", true, true],
		["MiniMax-M2.5", true, undefined],
	] as const)(
		"%s with reasoning %s sends enable_thinking %s",
		async (apiModelId, enableReasoningEffort, expected) => {
			const request = await stream({ apiModelId, enableReasoningEffort })

			expect(request.body.model).toBe(apiModelId)
			expect(request.body.enable_thinking).toBe(expected)
			expect(request.body).not.toHaveProperty("thinking")
		},
	)

	it("sends the same switch in a one-shot completion", async () => {
		const result = await handler({ apiModelId: "qwen3.6-plus", enableReasoningEffort: true }).completePrompt("hi")

		expect(result).toBe("ok")
		expect(sent[0].body).toMatchObject({ model: "qwen3.6-plus", enable_thinking: true })
		expect(sent[0].body).not.toHaveProperty("stream")
	})
})
