import axios from "axios"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { DEFAULT_HEADERS } from "../../constants"
import { CONTROL_REQUEST_TIMEOUT_MS } from "../../utils/timeout-config"
import { probeOpenAiCompatibleServer } from "../serverProbe"

vi.mock("axios", () => ({
	default: {
		get: vi.fn(),
		isAxiosError: (err: unknown) => Boolean(err && typeof err === "object" && "isAxiosError" in err),
	},
}))

const mockedGet = vi.mocked(axios.get)

function axiosError(message: string, status?: number, statusText?: string) {
	return {
		isAxiosError: true,
		message,
		...(status !== undefined ? { response: { status, statusText } } : {}),
	}
}

describe("probeOpenAiCompatibleServer", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("rejects empty or invalid base URLs without making requests", async () => {
		expect(await probeOpenAiCompatibleServer({ baseUrl: "" })).toEqual({
			ok: false,
			error: "Invalid base URL",
		})
		expect(await probeOpenAiCompatibleServer({ baseUrl: "not-a-url" })).toEqual({
			ok: false,
			error: "Invalid base URL",
		})
		expect(mockedGet).not.toHaveBeenCalled()
	})

	it("prefers llama.cpp /props n_ctx over /models meta.n_ctx_train and reads modalities.vision", async () => {
		mockedGet.mockImplementation(async (url: string) => {
			if (url.endsWith("/v1/models")) {
				return {
					data: {
						data: [
							{
								id: "qwen2.5-vl",
								meta: { n_ctx_train: 131072 },
							},
						],
					},
				} as any
			}
			if (url.endsWith("/props")) {
				return {
					data: {
						default_generation_settings: { n_ctx: 32768 },
						modalities: { vision: true },
					},
				} as any
			}
			throw new Error(`Unexpected URL: ${url}`)
		})

		const result = await probeOpenAiCompatibleServer({
			baseUrl: "http://localhost:8080/v1/",
			apiKey: "secret",
			headers: { "X-Custom": "1" },
		})

		expect(mockedGet).toHaveBeenCalledWith("http://localhost:8080/v1/models", {
			timeout: CONTROL_REQUEST_TIMEOUT_MS,
			headers: {
				...DEFAULT_HEADERS,
				"X-Custom": "1",
				Authorization: "Bearer secret",
			},
		})
		expect(mockedGet).toHaveBeenCalledWith("http://localhost:8080/props", {
			timeout: CONTROL_REQUEST_TIMEOUT_MS,
			headers: {
				...DEFAULT_HEADERS,
				"X-Custom": "1",
				Authorization: "Bearer secret",
			},
		})
		expect(result).toEqual({
			ok: true,
			contextWindow: 32768,
			supportsImages: true,
			serverKind: "llama.cpp",
			detectedModelId: "qwen2.5-vl",
		})
	})

	it("falls back to /models max_model_len for vLLM when /props returns 404", async () => {
		mockedGet.mockImplementation(async (url: string) => {
			if (url.endsWith("/v1/models")) {
				return {
					data: {
						data: [
							{ id: "model-a", max_model_len: 8192 },
							{ id: "model-b", max_model_len: 65536, capabilities: { vision: true } },
						],
					},
				} as any
			}
			throw axiosError("Not Found", 404, "Not Found")
		})

		const result = await probeOpenAiCompatibleServer({
			baseUrl: "http://localhost:8000/v1",
			modelId: "model-b",
		})

		expect(result).toEqual({
			ok: true,
			contextWindow: 65536,
			supportsImages: true,
			serverKind: "vllm",
			detectedModelId: "model-b",
		})
	})

	it("reads LM Studio loaded_context_length and falls back to max_context_length", async () => {
		mockedGet
			.mockResolvedValueOnce({
				data: {
					data: [{ id: "lm-1", loaded_context_length: 16384, max_context_length: 131072 }],
				},
			} as any)
			.mockRejectedValueOnce(axiosError("Not Found", 404))

		expect(await probeOpenAiCompatibleServer({ baseUrl: "http://localhost:1234/v1" })).toEqual({
			ok: true,
			contextWindow: 16384,
			serverKind: "lmstudio",
			detectedModelId: "lm-1",
		})

		mockedGet
			.mockResolvedValueOnce({
				data: {
					data: [{ id: "lm-2", max_context_length: 32768, modalities: { vision: true } }],
				},
			} as any)
			.mockRejectedValueOnce(axiosError("Not Found", 404))

		expect(await probeOpenAiCompatibleServer({ baseUrl: "http://localhost:1234/v1" })).toEqual({
			ok: true,
			contextWindow: 32768,
			supportsImages: true,
			serverKind: "lmstudio",
			detectedModelId: "lm-2",
		})
	})

	it("falls back to llama.cpp /models meta.n_ctx_train when /props has no n_ctx", async () => {
		mockedGet.mockImplementation(async (url: string) => {
			if (url.endsWith("/v1/models")) {
				return {
					data: {
						data: [{ id: "gemma-3", meta: { n_ctx_train: 131072 } }],
					},
				} as any
			}
			return {
				data: {
					modalities: { vision: false },
				},
			} as any
		})

		const result = await probeOpenAiCompatibleServer({ baseUrl: "http://localhost:8080/v1" })
		expect(result).toEqual({
			ok: true,
			contextWindow: 131072,
			supportsImages: false,
			serverKind: "llama.cpp",
			detectedModelId: "gemma-3",
		})
	})

	it("returns ok: true with /props data even when /models fails", async () => {
		mockedGet.mockImplementation(async (url: string) => {
			if (url.endsWith("/v1/models")) {
				throw axiosError("Not Found", 404, "Not Found")
			}
			return {
				data: {
					default_generation_settings: { n_ctx: 16384 },
					modalities: { vision: true },
				},
			} as any
		})

		const result = await probeOpenAiCompatibleServer({ baseUrl: "http://localhost:8080/v1" })
		expect(result).toEqual({
			ok: true,
			contextWindow: 16384,
			supportsImages: true,
			serverKind: "llama.cpp",
		})
	})

	it("returns ok: false when both /models and /props fail", async () => {
		mockedGet
			.mockRejectedValueOnce(axiosError("connect ECONNREFUSED 127.0.0.1:8080"))
			.mockRejectedValueOnce(axiosError("connect ECONNREFUSED 127.0.0.1:8080"))

		const result = await probeOpenAiCompatibleServer({ baseUrl: "http://localhost:8080/v1" })
		expect(result).toEqual({
			ok: false,
			error: "connect ECONNREFUSED 127.0.0.1:8080",
		})
	})

	it("strips /v1 from subpath URLs and preserves query strings cleanly", async () => {
		mockedGet.mockResolvedValue({ data: { data: [] } } as any)

		await probeOpenAiCompatibleServer({ baseUrl: "http://localhost:8080/api/v1/?token=abc" })

		expect(mockedGet).toHaveBeenCalledWith("http://localhost:8080/api/v1/models?token=abc", expect.any(Object))
		expect(mockedGet).toHaveBeenCalledWith("http://localhost:8080/api/props?token=abc", expect.any(Object))
	})
})
