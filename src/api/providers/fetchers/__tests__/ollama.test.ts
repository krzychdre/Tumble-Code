import axios from "axios"

import { getOllamaModelInfo, getOllamaModels, normalizeOllamaBaseUrl, parseOllamaModel } from "../ollama"
import { CONTROL_REQUEST_TIMEOUT_MS } from "../../utils/timeout-config"
import ollamaModelsData from "./fixtures/ollama-model-details.json"
import { logger } from "../../../../utils/logging"

// Mock axios
vi.mock("axios")
const mockedAxios = axios as any

describe("Ollama Fetcher", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	describe("parseOllamaModel", () => {
		it("should correctly parse Ollama model info", () => {
			const modelData = ollamaModelsData["qwen3-2to16:latest"]
			const parsedModel = parseOllamaModel(modelData)

			expect(parsedModel).toEqual({
				maxTokens: 40960,
				contextWindow: 40960,
				supportsImages: false,
				supportsPromptCache: true,
				inputPrice: 0,
				outputPrice: 0,
				cacheWritesPrice: 0,
				cacheReadsPrice: 0,
				description: "Family: qwen3, Context: 40960, Size: 32.8B",
			})
		})

		it("should handle models with null families field", () => {
			const modelDataWithNullFamilies = {
				...ollamaModelsData["qwen3-2to16:latest"],
				details: {
					...ollamaModelsData["qwen3-2to16:latest"].details,
					families: null,
				},
			}

			const parsedModel = parseOllamaModel(modelDataWithNullFamilies as any)

			expect(parsedModel).toEqual({
				maxTokens: 40960,
				contextWindow: 40960,
				supportsImages: false,
				supportsPromptCache: true,
				inputPrice: 0,
				outputPrice: 0,
				cacheWritesPrice: 0,
				cacheReadsPrice: 0,
				description: "Family: qwen3, Context: 40960, Size: 32.8B",
			})
		})

		it("should return null when capabilities does not include 'tools'", () => {
			const modelDataWithoutTools = {
				...ollamaModelsData["qwen3-2to16:latest"],
				capabilities: ["completion"], // No "tools" capability
			}

			const parsedModel = parseOllamaModel(modelDataWithoutTools as any)

			// Models without tools capability are filtered out (return null)
			expect(parsedModel).toBeNull()
		})

		it("should return model info when capabilities includes 'tools'", () => {
			const modelDataWithTools = {
				...ollamaModelsData["qwen3-2to16:latest"],
				capabilities: ["completion", "tools"], // Has "tools" capability
			}

			const parsedModel = parseOllamaModel(modelDataWithTools as any)

			expect(parsedModel).not.toBeNull()
			expect(parsedModel!.contextWindow).toBeGreaterThan(0)
		})

		it("should return null when capabilities is undefined (no tool support)", () => {
			const modelDataWithoutCapabilities = {
				...ollamaModelsData["qwen3-2to16:latest"],
				capabilities: undefined, // No capabilities array
			}

			const parsedModel = parseOllamaModel(modelDataWithoutCapabilities as any)

			// Models without explicit tools capability are filtered out
			expect(parsedModel).toBeNull()
		})

		it("should return null when model has vision but no tools capability", () => {
			const modelDataWithVision = {
				...ollamaModelsData["qwen3-2to16:latest"],
				capabilities: ["completion", "vision"],
			}

			const parsedModel = parseOllamaModel(modelDataWithVision as any)

			// No "tools" capability means filtered out
			expect(parsedModel).toBeNull()
		})

		it("should return model with both vision and tools when both capabilities present", () => {
			const modelDataWithBoth = {
				...ollamaModelsData["qwen3-2to16:latest"],
				capabilities: ["completion", "vision", "tools"],
			}

			const parsedModel = parseOllamaModel(modelDataWithBoth as any)

			expect(parsedModel).not.toBeNull()
			expect(parsedModel!.supportsImages).toBe(true)
			expect(parsedModel!.contextWindow).toBeGreaterThan(0)
		})

		// https://docs.ollama.com/capabilities/thinking.md: `/api/show` returns `thinking: { values, default }`.
		it.each([
			{
				name: "named levels with their default",
				thinking: { values: ["low", "medium", "high"], default: "medium" },
				reasoning: { supportsReasoningEffort: ["low", "medium", "high"], reasoningEffort: "medium" },
			},
			{
				name: "levels that can be turned off, without names outside our set",
				thinking: { values: [false, "low", "turbo", "max"], default: false },
				reasoning: { supportsReasoningEffort: ["disable", "low", "max"] },
			},
			{
				name: "an on/off control as the thinking toggle",
				thinking: { values: [false, true], default: true },
				reasoning: { supportsReasoningBinary: true },
			},
			{
				name: "no control for a model without thinking",
				thinking: { values: [false], default: false },
				reasoning: {},
			},
			{ name: "no control without thinking metadata", thinking: undefined, reasoning: {} },
		])("maps $name", ({ thinking, reasoning }) => {
			const parsedModel = parseOllamaModel({ ...ollamaModelsData["qwen3-2to16:latest"], thinking })

			expect({
				supportsReasoningEffort: parsedModel!.supportsReasoningEffort,
				reasoningEffort: parsedModel!.reasoningEffort,
				supportsReasoningBinary: parsedModel!.supportsReasoningBinary,
			}).toEqual(reasoning)
		})
	})

	describe("getOllamaModels", () => {
		it("should fetch model list from /api/tags and include models with tools capability", async () => {
			const baseUrl = "http://localhost:11434"
			const modelName = "devstral2to16:latest"

			const mockApiTagsResponse = {
				models: [
					{
						name: modelName,
						model: modelName,
						modified_at: "2025-06-03T09:23:22.610222878-04:00",
						size: 14333928010,
						digest: "6a5f0c01d2c96c687d79e32fdd25b87087feb376bf9838f854d10be8cf3c10a5",
						details: {
							family: "llama",
							families: ["llama"],
							format: "gguf",
							parameter_size: "23.6B",
							parent_model: "",
							quantization_level: "Q4_K_M",
						},
					},
				],
			}
			const mockApiShowResponse = {
				license: "Mock License",
				modelfile: "FROM /path/to/blob\nTEMPLATE {{ .Prompt }}",
				parameters: "num_ctx 4096\nstop_token <eos>",
				template: "{{ .System }}USER: {{ .Prompt }}ASSISTANT:",
				modified_at: "2025-06-03T09:23:22.610222878-04:00",
				details: {
					parent_model: "",
					format: "gguf",
					family: "llama",
					families: ["llama"],
					parameter_size: "23.6B",
					quantization_level: "Q4_K_M",
				},
				model_info: {
					"ollama.context_length": 4096,
					"some.other.info": "value",
				},
				capabilities: ["completion", "tools"], // Has tools capability
			}

			mockedAxios.get.mockResolvedValueOnce({ data: mockApiTagsResponse })
			mockedAxios.post.mockResolvedValueOnce({ data: mockApiShowResponse })

			const result = await getOllamaModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/api/tags`, {
				headers: {},
				timeout: CONTROL_REQUEST_TIMEOUT_MS,
			})

			expect(mockedAxios.post).toHaveBeenCalledTimes(1)
			expect(mockedAxios.post).toHaveBeenCalledWith(
				`${baseUrl}/api/show`,
				{ model: modelName },
				{ headers: {}, timeout: CONTROL_REQUEST_TIMEOUT_MS },
			)

			expect(typeof result).toBe("object")
			expect(result).not.toBeInstanceOf(Array)
			expect(Object.keys(result).length).toBe(1)
			expect(result[modelName]).toBeDefined()

			const expectedParsedDetails = parseOllamaModel(mockApiShowResponse as any)
			expect(result[modelName]).toEqual(expectedParsedDetails)
		})

		it("should filter out models without tools capability", async () => {
			const baseUrl = "http://localhost:11434"
			const modelName = "no-tools-model:latest"

			const mockApiTagsResponse = {
				models: [
					{
						name: modelName,
						model: modelName,
						modified_at: "2025-06-03T09:23:22.610222878-04:00",
						size: 14333928010,
						digest: "6a5f0c01d2c96c687d79e32fdd25b87087feb376bf9838f854d10be8cf3c10a5",
						details: {
							family: "llama",
							families: ["llama"],
							format: "gguf",
							parameter_size: "23.6B",
							parent_model: "",
							quantization_level: "Q4_K_M",
						},
					},
				],
			}
			const mockApiShowResponse = {
				license: "Mock License",
				modelfile: "FROM /path/to/blob\nTEMPLATE {{ .Prompt }}",
				parameters: "num_ctx 4096\nstop_token <eos>",
				template: "{{ .System }}USER: {{ .Prompt }}ASSISTANT:",
				modified_at: "2025-06-03T09:23:22.610222878-04:00",
				details: {
					parent_model: "",
					format: "gguf",
					family: "llama",
					families: ["llama"],
					parameter_size: "23.6B",
					quantization_level: "Q4_K_M",
				},
				model_info: {
					"ollama.context_length": 4096,
					"some.other.info": "value",
				},
				capabilities: ["completion"], // No tools capability
			}

			mockedAxios.get.mockResolvedValueOnce({ data: mockApiTagsResponse })
			mockedAxios.post.mockResolvedValueOnce({ data: mockApiShowResponse })

			const result = await getOllamaModels(baseUrl)

			// Model without tools capability should be filtered out
			expect(Object.keys(result).length).toBe(0)
			expect(result[modelName]).toBeUndefined()
		})

		it("should return an empty list if the initial /api/tags call fails", async () => {
			const baseUrl = "http://localhost:11434"
			mockedAxios.get.mockRejectedValueOnce(new Error("Network error"))
			vi.spyOn(logger, "error").mockImplementation(() => {}) // Suppress the logged error

			const result = await getOllamaModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/api/tags`, {
				headers: {},
				timeout: CONTROL_REQUEST_TIMEOUT_MS,
			})
			expect(mockedAxios.post).not.toHaveBeenCalled()
			expect(result).toEqual({})
		})

		it("should log an info message and return an empty object on ECONNREFUSED", async () => {
			const baseUrl = "http://localhost:11434"
			const loggerWarnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {}) // Spy and suppress output

			const econnrefusedError = new Error("Connection refused") as any
			econnrefusedError.code = "ECONNREFUSED"
			mockedAxios.get.mockRejectedValueOnce(econnrefusedError)

			const result = await getOllamaModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/api/tags`, {
				headers: {},
				timeout: CONTROL_REQUEST_TIMEOUT_MS,
			})
			expect(mockedAxios.post).not.toHaveBeenCalled()
			expect(loggerWarnSpy).toHaveBeenCalledWith(`Failed connecting to Ollama at ${baseUrl}`)
			expect(result).toEqual({})

			loggerWarnSpy.mockRestore() // Restore original logger.info
		})

		it("should handle models with null families field in API response", async () => {
			const baseUrl = "http://localhost:11434"
			const modelName = "test-model:latest"

			const mockApiTagsResponse = {
				models: [
					{
						name: modelName,
						model: modelName,
						modified_at: "2025-06-03T09:23:22.610222878-04:00",
						size: 14333928010,
						digest: "6a5f0c01d2c96c687d79e32fdd25b87087feb376bf9838f854d10be8cf3c10a5",
						details: {
							family: "llama",
							families: null, // This is the case we're testing
							format: "gguf",
							parameter_size: "23.6B",
							parent_model: "",
							quantization_level: "Q4_K_M",
						},
					},
				],
			}
			const mockApiShowResponse = {
				license: "Mock License",
				modelfile: "FROM /path/to/blob\nTEMPLATE {{ .Prompt }}",
				parameters: "num_ctx 4096\nstop_token <eos>",
				template: "{{ .System }}USER: {{ .Prompt }}ASSISTANT:",
				modified_at: "2025-06-03T09:23:22.610222878-04:00",
				details: {
					parent_model: "",
					format: "gguf",
					family: "llama",
					families: null, // This is the case we're testing
					parameter_size: "23.6B",
					quantization_level: "Q4_K_M",
				},
				model_info: {
					"ollama.context_length": 4096,
					"some.other.info": "value",
				},
				capabilities: ["completion", "tools"], // Has tools capability
			}

			mockedAxios.get.mockResolvedValueOnce({ data: mockApiTagsResponse })
			mockedAxios.post.mockResolvedValueOnce({ data: mockApiShowResponse })

			const result = await getOllamaModels(baseUrl)

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/api/tags`, {
				headers: {},
				timeout: CONTROL_REQUEST_TIMEOUT_MS,
			})

			expect(mockedAxios.post).toHaveBeenCalledTimes(1)
			expect(mockedAxios.post).toHaveBeenCalledWith(
				`${baseUrl}/api/show`,
				{ model: modelName },
				{ headers: {}, timeout: CONTROL_REQUEST_TIMEOUT_MS },
			)

			expect(typeof result).toBe("object")
			expect(result).not.toBeInstanceOf(Array)
			expect(Object.keys(result).length).toBe(1)
			expect(result[modelName]).toBeDefined()

			// Verify the model was parsed correctly despite null families
			expect(result[modelName].description).toBe("Family: llama, Context: 4096, Size: 23.6B")
		})

		it("should include Authorization header when API key is provided", async () => {
			const baseUrl = "http://localhost:11434"
			const apiKey = "test-api-key-123"
			const modelName = "test-model:latest"

			const mockApiTagsResponse = {
				models: [
					{
						name: modelName,
						model: modelName,
						modified_at: "2025-06-03T09:23:22.610222878-04:00",
						size: 14333928010,
						digest: "6a5f0c01d2c96c687d79e32fdd25b87087feb376bf9838f854d10be8cf3c10a5",
						details: {
							family: "llama",
							families: ["llama"],
							format: "gguf",
							parameter_size: "23.6B",
							parent_model: "",
							quantization_level: "Q4_K_M",
						},
					},
				],
			}
			const mockApiShowResponse = {
				license: "Mock License",
				modelfile: "FROM /path/to/blob\nTEMPLATE {{ .Prompt }}",
				parameters: "num_ctx 4096\nstop_token <eos>",
				template: "{{ .System }}USER: {{ .Prompt }}ASSISTANT:",
				modified_at: "2025-06-03T09:23:22.610222878-04:00",
				details: {
					parent_model: "",
					format: "gguf",
					family: "llama",
					families: ["llama"],
					parameter_size: "23.6B",
					quantization_level: "Q4_K_M",
				},
				model_info: {
					"ollama.context_length": 4096,
					"some.other.info": "value",
				},
				capabilities: ["completion", "tools"], // Has tools capability
			}

			mockedAxios.get.mockResolvedValueOnce({ data: mockApiTagsResponse })
			mockedAxios.post.mockResolvedValueOnce({ data: mockApiShowResponse })

			const result = await getOllamaModels(baseUrl, apiKey)

			const expectedHeaders = { Authorization: `Bearer ${apiKey}` }

			expect(mockedAxios.get).toHaveBeenCalledTimes(1)
			expect(mockedAxios.get).toHaveBeenCalledWith(`${baseUrl}/api/tags`, {
				headers: expectedHeaders,
				timeout: CONTROL_REQUEST_TIMEOUT_MS,
			})

			expect(mockedAxios.post).toHaveBeenCalledTimes(1)
			expect(mockedAxios.post).toHaveBeenCalledWith(
				`${baseUrl}/api/show`,
				{ model: modelName },
				{ headers: expectedHeaders, timeout: CONTROL_REQUEST_TIMEOUT_MS },
			)

			expect(typeof result).toBe("object")
			expect(result).not.toBeInstanceOf(Array)
			expect(Object.keys(result).length).toBe(1)
			expect(result[modelName]).toBeDefined()
		})

		it("keeps valid models when one /api/show fails or returns malformed data", async () => {
			vi.spyOn(logger, "error").mockImplementation(() => {})
			const baseUrl = "http://localhost:11434"
			const details = {
				family: "llama",
				families: ["llama"],
				format: "gguf",
				parameter_size: "8B",
			}
			mockedAxios.get.mockResolvedValueOnce({
				data: {
					models: [
						{ name: "good:latest", model: "good:latest", details },
						{ name: "broken:latest", model: "broken:latest", details },
						{ name: "malformed:latest", model: "malformed:latest", details },
					],
				},
			})
			mockedAxios.post
				.mockResolvedValueOnce({
					data: {
						details,
						model_info: { "llama.context_length": 8192 },
						capabilities: ["completion", "tools"],
					},
				})
				.mockRejectedValueOnce(new Error("timeout"))
				.mockResolvedValueOnce({ data: { unexpected: true } })

			const result = await getOllamaModels(baseUrl)

			expect(Object.keys(result)).toEqual(["good:latest"])
		})

		it("normalizes trailing slashes in baseUrl for /api/tags, /api/show and warnings", async () => {
			expect(normalizeOllamaBaseUrl("http://localhost:11434///")).toBe("http://localhost:11434")
			expect(normalizeOllamaBaseUrl("")).toBe("http://localhost:11434")
			expect(normalizeOllamaBaseUrl(undefined)).toBe("http://localhost:11434")

			const details = {
				family: "llama",
				families: ["llama"],
				format: "gguf",
				parameter_size: "8B",
			}
			mockedAxios.get.mockResolvedValueOnce({
				data: { models: [{ name: "m:latest", model: "m:latest", details }] },
			})
			mockedAxios.post.mockResolvedValueOnce({
				data: {
					details,
					model_info: { "llama.context_length": 8192 },
					capabilities: ["completion", "tools"],
				},
			})

			await getOllamaModels("http://localhost:11434///")

			expect(mockedAxios.get).toHaveBeenCalledWith("http://localhost:11434/api/tags", {
				headers: {},
				timeout: CONTROL_REQUEST_TIMEOUT_MS,
			})
			expect(mockedAxios.post).toHaveBeenCalledWith(
				"http://localhost:11434/api/show",
				{ model: "m:latest" },
				{ headers: {}, timeout: CONTROL_REQUEST_TIMEOUT_MS },
			)
		})

		it("normalizes trailing slashes in getOllamaModelInfo", async () => {
			mockedAxios.post.mockResolvedValueOnce({
				data: {
					details: { family: "llama", parameter_size: "8B" },
					model_info: { "llama.context_length": 8192 },
					capabilities: ["completion", "tools"],
				},
			})

			const info = await getOllamaModelInfo("http://localhost:11434/", undefined, "m:latest")

			expect(info).not.toBeNull()
			expect(mockedAxios.post).toHaveBeenCalledWith(
				"http://localhost:11434/api/show",
				{ model: "m:latest" },
				{ headers: {}, timeout: CONTROL_REQUEST_TIMEOUT_MS },
			)
		})

		it("bounds concurrent /api/show calls when many models are installed", async () => {
			const details = {
				family: "llama",
				families: ["llama"],
				format: "gguf",
				parameter_size: "8B",
			}
			const models = Array.from({ length: 12 }, (_, i) => ({
				name: `m${i}:latest`,
				model: `m${i}:latest`,
				details,
			}))
			mockedAxios.get.mockResolvedValueOnce({ data: { models } })

			let inFlight = 0
			let maxInFlight = 0
			mockedAxios.post.mockImplementation(async () => {
				inFlight++
				maxInFlight = Math.max(maxInFlight, inFlight)
				await new Promise((resolve) => setTimeout(resolve, 10))
				inFlight--
				return {
					data: {
						details,
						model_info: { "llama.context_length": 8192 },
						capabilities: ["completion", "tools"],
					},
				}
			})

			const result = await getOllamaModels("http://localhost:11434")

			expect(Object.keys(result)).toHaveLength(12)
			expect(maxInFlight).toBeLessThanOrEqual(6)
		})
	})
})
