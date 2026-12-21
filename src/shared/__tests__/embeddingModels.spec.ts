import { describe, it, expect } from "vitest"
import {
	getModelDimension,
	getModelQueryPrefix,
	getModelScoreThreshold,
	getDefaultModelId,
	EMBEDDING_MODEL_PROFILES,
} from "../embeddingModels"

describe("embeddingModels", () => {
	describe("EMBEDDING_MODEL_PROFILES", () => {
		it("should have gemini provider with gemini-embedding-001 model", () => {
			const geminiProfiles = EMBEDDING_MODEL_PROFILES.gemini
			expect(geminiProfiles).toBeDefined()
			expect(geminiProfiles!["gemini-embedding-001"]).toBeDefined()
			expect(geminiProfiles!["gemini-embedding-001"].dimension).toBe(3072)
		})
	})

	describe("getModelDimension", () => {
		it("should return dimension for gemini-embedding-001", () => {
			const dimension = getModelDimension("gemini", "gemini-embedding-001")
			expect(dimension).toBe(3072)
		})

		it("resolves the retired text-embedding-004 to gemini-embedding-001, which GeminiEmbedder sends instead", () => {
			expect(getModelDimension("gemini", "text-embedding-004")).toBe(3072)
		})

		it("should return undefined for unknown model", () => {
			const dimension = getModelDimension("gemini", "unknown-model")
			expect(dimension).toBeUndefined()
		})

		it("should return undefined for unknown provider", () => {
			const dimension = getModelDimension("unknown-provider" as any, "some-model")
			expect(dimension).toBeUndefined()
		})

		it("should return correct dimensions for openai models", () => {
			expect(getModelDimension("openai", "text-embedding-3-small")).toBe(1536)
			expect(getModelDimension("openai", "text-embedding-3-large")).toBe(3072)
			expect(getModelDimension("openai", "text-embedding-ada-002")).toBe(1536)
		})
	})

	// Ollama names one model with a namespace, :latest, or a quantization after the size; only the
	// size changes the vectors.
	describe("Ollama model ids", () => {
		const QWEN3 =
			"Instruct: Given a question about coding, retrieval code or passage that can solve user's question\nQuery:"
		const NOMIC_CODE = "Represent this query for searching relevant code: "

		it.each<[string, number | undefined, string | undefined]>([
			["nomic-embed-text:latest", 768, undefined],
			["manutic/nomic-embed-code", 3584, NOMIC_CODE],
			["manutic/nomic-embed-code:latest", 3584, NOMIC_CODE],
			["qwen3-embedding", 4096, QWEN3],
			["qwen3-embedding:latest", 4096, QWEN3],
			["qwen3-embedding:0.6b", 1024, QWEN3],
			["qwen3-embedding:4b-q8_0", 2560, QWEN3],
			["qwen3-embedding:8b-fp16", 4096, QWEN3],
			["embeddinggemma:300m-qat-q4_0", 768, "task: code retrieval | query: "],
			["embeddinggemma-2:270m-q8_0-text", 768, "task: code retrieval | query: "],
			// A size or tag the table does not know has no profile, never the :latest one
			["qwen3-embedding:2b", undefined, undefined],
			["nomic-embed-text:v1.5", undefined, undefined],
		])("%s: dimension %s", (modelId, dimension, queryPrefix) => {
			expect(getModelDimension("ollama", modelId)).toBe(dimension)
			expect(getModelQueryPrefix("ollama", modelId)).toBe(queryPrefix)
		})

		it("matches tagged ids for Ollama only", () => {
			expect(getModelDimension("openai-compatible", "nomic-embed-code:latest")).toBeUndefined()
		})

		it("has a profile for the default model", () => {
			expect(getModelDimension("ollama", getDefaultModelId("ollama"))).toBe(768)
		})
	})

	describe("getModelScoreThreshold", () => {
		it("should return score threshold for gemini-embedding-001", () => {
			const threshold = getModelScoreThreshold("gemini", "gemini-embedding-001")
			expect(threshold).toBe(0.4)
		})

		it("should return score threshold for deprecated text-embedding-004", () => {
			const threshold = getModelScoreThreshold("gemini", "text-embedding-004")
			expect(threshold).toBe(0.4)
		})

		it("should return undefined for unknown model", () => {
			const threshold = getModelScoreThreshold("gemini", "unknown-model")
			expect(threshold).toBeUndefined()
		})
	})

	describe("getDefaultModelId", () => {
		it("should return gemini-embedding-001 for gemini provider", () => {
			const defaultModel = getDefaultModelId("gemini")
			expect(defaultModel).toBe("gemini-embedding-001")
		})

		it("should return text-embedding-3-small for openai provider", () => {
			const defaultModel = getDefaultModelId("openai")
			expect(defaultModel).toBe("text-embedding-3-small")
		})

		it("should return codestral-embed-2505 for mistral provider", () => {
			const defaultModel = getDefaultModelId("mistral")
			expect(defaultModel).toBe("codestral-embed-2505")
		})
	})
})
