// Construction and model resolution. What the handler sends and how it reads the
// answer is pinned at the HTTP level in moonshot-wire.spec.ts and
// moonshot-stream-errors.spec.ts (API-4).

import { moonshotDefaultModelId, moonshotModels, moonshotUnknownModelStandInId } from "@tumble-code/types"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import { MoonshotHandler } from "../moonshot"

describe("MoonshotHandler", () => {
	let handler: MoonshotHandler
	let mockOptions: ApiHandlerOptions

	beforeEach(() => {
		mockOptions = {
			moonshotApiKey: "test-api-key",
			apiModelId: "kimi-k2.6",
			moonshotBaseUrl: "https://api.moonshot.ai/v1",
		}
		handler = new MoonshotHandler(mockOptions)
		vi.clearAllMocks()
	})

	describe("constructor", () => {
		it("should initialize with provided options", () => {
			expect(handler).toBeInstanceOf(MoonshotHandler)
			expect(handler.getModel().id).toBe(mockOptions.apiModelId)
		})

		it("should use default model ID if not provided", () => {
			const handlerWithoutModel = new MoonshotHandler({
				...mockOptions,
				apiModelId: undefined,
			})
			expect(handlerWithoutModel.getModel().id).toBe(moonshotDefaultModelId)
		})

		it("should use default base URL if not provided", () => {
			const handlerWithoutBaseUrl = new MoonshotHandler({
				...mockOptions,
				moonshotBaseUrl: undefined,
			})
			expect(handlerWithoutBaseUrl).toBeInstanceOf(MoonshotHandler)
		})

		it("should use chinese base URL if provided", () => {
			const customBaseUrl = "https://api.moonshot.cn/v1"
			const handlerWithCustomUrl = new MoonshotHandler({
				...mockOptions,
				moonshotBaseUrl: customBaseUrl,
			})
			expect(handlerWithCustomUrl).toBeInstanceOf(MoonshotHandler)
		})
	})

	describe("getModel", () => {
		it("should return model info for valid model ID", () => {
			const model = handler.getModel()
			expect(model.id).toBe(mockOptions.apiModelId)
			expect(model.info).toBeDefined()
			expect(model.info.maxTokens).toBe(32_768)
			expect(model.info.contextWindow).toBe(262_144)
			expect(model.info.supportsImages).toBe(true)
			expect(model.info.supportsTemperature).toBe(false)
			expect(model.info.supportsPromptCache).toBe(true)
		})

		it("should return provided model ID with the stand-in info if model does not exist", () => {
			const handlerWithInvalidModel = new MoonshotHandler({
				...mockOptions,
				apiModelId: "invalid-model",
			})
			const model = handlerWithInvalidModel.getModel()
			expect(model.id).toBe("invalid-model") // Returns provided ID
			expect(model.info).toBeDefined()
			// Not Kimi K3's info: the K2 line rejects its reasoning_effort
			expect(model.info).toEqual(moonshotModels[moonshotUnknownModelStandInId])
			expect(model.info.supportsPromptCache).toBe(true)
		})

		it("should return default model if no model ID is provided", () => {
			const handlerWithoutModel = new MoonshotHandler({
				...mockOptions,
				apiModelId: undefined,
			})
			const model = handlerWithoutModel.getModel()
			expect(model.id).toBe(moonshotDefaultModelId)
			expect(model.info).toBeDefined()
			expect(model.info.supportsPromptCache).toBe(true)
		})

		it("should include model parameters from getModelParams", () => {
			const model = handler.getModel()
			expect(model).toHaveProperty("temperature")
			expect(model).toHaveProperty("maxTokens")
		})
	})

	describe("fallback output token estimation", () => {
		it("counts text, reasoning, and tool_call_partial name/arguments when server omits usage", async () => {
			const baseProto = Object.getPrototypeOf(MoonshotHandler.prototype)
			const baseCreateSpy = vi.spyOn(baseProto, "createMessage").mockImplementation(async function* () {
				yield { type: "reasoning", text: "plan " }
				yield { type: "text", text: "reply " }
				yield { type: "tool_call_partial", index: 0, id: "tc_1", name: "read_file" }
				yield { type: "tool_call_partial", index: 0, arguments: '{"path":"a.ts"}' }
			})
			const countTokensSpy = vi
				.spyOn(handler, "countTokens")
				.mockResolvedValueOnce(10) // input tokens
				.mockResolvedValueOnce(25) // output tokens

			try {
				const chunks: any[] = []
				for await (const chunk of handler.createMessage("sys", [{ role: "user", content: "hi" }])) {
					chunks.push(chunk)
				}

				expect(countTokensSpy).toHaveBeenNthCalledWith(2, [
					{ type: "text", text: 'plan reply read_file{"path":"a.ts"}' },
				])
				expect(chunks.filter((c) => c.type === "usage")).toEqual([
					{ type: "usage", inputTokens: 10, outputTokens: 25 },
				])
			} finally {
				baseCreateSpy.mockRestore()
				countTokensSpy.mockRestore()
			}
		})
	})
})
