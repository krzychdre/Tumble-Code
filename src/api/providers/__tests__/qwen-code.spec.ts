// What the Qwen Code (Alibaba Token Plan) handler puts on the wire. The global `fetch`
// is the only stub; the OpenAI SDK runs for real.
// https://www.alibabacloud.com/help/en/model-studio/more-tools
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
// https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions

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

	it("posts to the international Token Plan endpoint with the key as a bearer token and the default model", async () => {
		const request = await stream()

		expect(request.url).toBe(
			"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
		)
		expect(request.headers.get("authorization")).toBe("Bearer sk-sp-test")
		expect(request.body.model).toBe("qwen3.7-plus")
	})

	it("posts to the China endpoint when it is picked", async () => {
		const request = await stream({
			qwenCodeBaseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
		})

		expect(request.url).toBe("https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions")
	})

	// The hybrid models get the reasoning checkbox both ways (the server default differs per model:
	// on for Qwen, off for Kimi K2.5). The effort models get reasoning_effort, the chosen level or the
	// model default (also for a level the model does not list), or enable_thinking false when
	// thinking is turned off; GLM-5.3 cannot turn it off. MiniMax-M2.5 always thinks and takes
	// neither field.
	it.each([
		["qwen3.7-plus", { enableReasoningEffort: true }, { enable_thinking: true }],
		["qwen3.7-plus", {}, { enable_thinking: false }],
		["qwen4-max", {}, { reasoning_effort: "high" }],
		["qwen3.8-max", { enableReasoningEffort: true, reasoningEffort: "low" }, { reasoning_effort: "low" }],
		["qwen3.6-flash", { enableReasoningEffort: true, reasoningEffort: "high" }, { reasoning_effort: "xhigh" }],
		["deepseek-v4-pro", { enableReasoningEffort: false, reasoningEffort: "disable" }, { enable_thinking: false }],
		["glm-5.3", { enableReasoningEffort: false, reasoningEffort: "disable" }, { reasoning_effort: "max" }],
		["MiniMax-M2.5", { enableReasoningEffort: true }, {}],
	] as const)("%s with %j sends %j", async (apiModelId, settings, expected) => {
		const request = await stream({ apiModelId, ...settings })
		const { enable_thinking, reasoning_effort } = request.body

		expect(request.body.model).toBe(apiModelId)
		expect({ enable_thinking, reasoning_effort }).toEqual({
			enable_thinking: undefined,
			reasoning_effort: undefined,
			...expected,
		})
		expect(request.body).not.toHaveProperty("thinking")
	})

	it("sends the same thinking fields in a one-shot completion", async () => {
		const result = await handler({ apiModelId: "glm-5.2", reasoningEffort: "max" }).completePrompt("hi")

		expect(result).toBe("ok")
		expect(sent[0].body).toMatchObject({ model: "glm-5.2", reasoning_effort: "max" })
		expect(sent[0].body).not.toHaveProperty("stream")
	})
})
