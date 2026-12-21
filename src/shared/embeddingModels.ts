/**
 * Defines profiles for different embedding models, including their dimensions.
 */

import type { EmbedderProvider, EmbeddingModelProfile, EmbeddingModelProfiles } from "@tumble-code/types"

// "Instruct: ...\nQuery:" is the query format of the Qwen3-Embedding model card; the task is the one
// Qwen evaluated coding questions with (CosQA, StackOverflowQA in evaluation/task_prompts.json).
const QWEN3_EMBEDDING_QUERY_PREFIX =
	"Instruct: Given a question about coding, retrieval code or passage that can solve user's question\nQuery:"

const NOMIC_EMBED_CODE_QUERY_PREFIX = "Represent this query for searching relevant code: "

// The "Code Retrieval" query and the untitled document of Gemini Embedding 2
// (ai.google.dev/gemini-api/docs/embeddings) and EmbeddingGemma 1 and 2 (their model cards).
const GEMINI_CODE_RETRIEVAL_PREFIXES = {
	queryPrefix: "task: code retrieval | query: ",
	documentPrefix: "title: none | text: ",
}

export const EMBEDDING_MODEL_PROFILES: EmbeddingModelProfiles = {
	openai: {
		"text-embedding-3-small": { dimension: 1536, scoreThreshold: 0.4 },
		"text-embedding-3-large": { dimension: 3072, scoreThreshold: 0.4 },
		"text-embedding-ada-002": { dimension: 1536, scoreThreshold: 0.4 },
	},
	// Keys are Ollama library names; findModelProfile() also matches namespaced and tagged ids.
	ollama: {
		"nomic-embed-text": { dimension: 768, scoreThreshold: 0.4 },
		// Not in the Ollama library; community copies such as manutic/nomic-embed-code.
		"nomic-embed-code": {
			dimension: 3584,
			scoreThreshold: 0.15,
			queryPrefix: NOMIC_EMBED_CODE_QUERY_PREFIX,
		},
		"mxbai-embed-large": { dimension: 1024, scoreThreshold: 0.4 },
		"all-minilm": { dimension: 384, scoreThreshold: 0.4 },
		// qwen3-embedding:latest is the 8b model.
		"qwen3-embedding": { dimension: 4096, scoreThreshold: 0.4, queryPrefix: QWEN3_EMBEDDING_QUERY_PREFIX },
		"qwen3-embedding:0.6b": { dimension: 1024, scoreThreshold: 0.4, queryPrefix: QWEN3_EMBEDDING_QUERY_PREFIX },
		"qwen3-embedding:4b": { dimension: 2560, scoreThreshold: 0.4, queryPrefix: QWEN3_EMBEDDING_QUERY_PREFIX },
		"qwen3-embedding:8b": { dimension: 4096, scoreThreshold: 0.4, queryPrefix: QWEN3_EMBEDDING_QUERY_PREFIX },
		// embeddinggemma:latest is the 300m model.
		embeddinggemma: { dimension: 768, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
		"embeddinggemma:300m": { dimension: 768, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
		// Every size runs the same 270m text model; the larger ones add image and audio encoders.
		// embeddinggemma-2:latest is the 740m model.
		"embeddinggemma-2": { dimension: 768, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
		"embeddinggemma-2:270m": { dimension: 768, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
		"embeddinggemma-2:440m": { dimension: 768, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
		"embeddinggemma-2:570m": { dimension: 768, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
		"embeddinggemma-2:740m": { dimension: 768, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
	},
	"openai-compatible": {
		"text-embedding-3-small": { dimension: 1536, scoreThreshold: 0.4 },
		"text-embedding-3-large": { dimension: 3072, scoreThreshold: 0.4 },
		"text-embedding-ada-002": { dimension: 1536, scoreThreshold: 0.4 },
		"nomic-embed-code": {
			dimension: 3584,
			scoreThreshold: 0.15,
			queryPrefix: NOMIC_EMBED_CODE_QUERY_PREFIX,
		},
	},
	gemini: {
		"gemini-embedding-001": { dimension: 3072, scoreThreshold: 0.4 },
		"gemini-embedding-2": { dimension: 3072, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
	},
	mistral: {
		"codestral-embed-2505": { dimension: 1536, scoreThreshold: 0.4 },
	},
	bedrock: {
		// Amazon Titan Embed models
		"amazon.titan-embed-text-v1": { dimension: 1536, scoreThreshold: 0.4 },
		"amazon.titan-embed-text-v2:0": { dimension: 1024, scoreThreshold: 0.4 },
		// Amazon Nova Embed models
		"amazon.nova-2-multimodal-embeddings-v1:0": { dimension: 1024, scoreThreshold: 0.4 },
		// Cohere Embed v4 (supports only text for now; multimodal image support planned)
		"cohere.embed-v4:0": { dimension: 1536, scoreThreshold: 0.4 },
		// Cohere Embed v3 models available through Bedrock
		"cohere.embed-english-v3": { dimension: 1024, scoreThreshold: 0.4 },
		"cohere.embed-multilingual-v3": { dimension: 1024, scoreThreshold: 0.4 },
	},
	openrouter: {
		// OpenAI models via OpenRouter
		"openai/text-embedding-3-small": { dimension: 1536, scoreThreshold: 0.4 },
		"openai/text-embedding-3-large": { dimension: 3072, scoreThreshold: 0.4 },
		"openai/text-embedding-ada-002": { dimension: 1536, scoreThreshold: 0.4 },
		// Google models via OpenRouter
		"google/gemini-embedding-001": { dimension: 3072, scoreThreshold: 0.4 },
		"google/gemini-embedding-2": { dimension: 3072, scoreThreshold: 0.4, ...GEMINI_CODE_RETRIEVAL_PREFIXES },
		// Mistral models via OpenRouter
		"mistralai/mistral-embed-2312": { dimension: 1024, scoreThreshold: 0.4 },
		"mistralai/codestral-embed-2505": { dimension: 1536, scoreThreshold: 0.4 },
		// Qwen models via OpenRouter
		"qwen/qwen3-embedding-4b": { dimension: 2560, scoreThreshold: 0.4, queryPrefix: QWEN3_EMBEDDING_QUERY_PREFIX },
		"qwen/qwen3-embedding-8b": { dimension: 4096, scoreThreshold: 0.4, queryPrefix: QWEN3_EMBEDDING_QUERY_PREFIX },
		// Voyage models via OpenRouter
		"mongodb/voyage-code-4": { dimension: 1024, scoreThreshold: 0.4 },
	},
}

/**
 * Model ids the provider shut down, mapped to the model the embedder sends in their place.
 * Profile lookups resolve them; the model picker, which lists EMBEDDING_MODEL_PROFILES, does not.
 */
export const RETIRED_EMBEDDING_MODELS: Partial<Record<EmbedderProvider, Record<string, string>>> = {
	// Shut down on 2026-01-14 (ai.google.dev/gemini-api/docs/deprecations).
	gemini: { "text-embedding-004": "gemini-embedding-001" },
}

/**
 * The profile key of an Ollama model id. Ollama names one model several ways: with a namespace
 * (`manutic/nomic-embed-code`), with `:latest`, or with a quantization after the size
 * (`qwen3-embedding:4b-q8_0`). Only the size changes the vectors, so only the size stays.
 */
function ollamaProfileKey(modelId: string): string {
	const [name, tag = "latest"] = modelId.slice(modelId.lastIndexOf("/") + 1).split(":")
	const size = tag.split("-")[0]
	return size === "latest" ? name : `${name}:${size}`
}

/** The profile of a model id: an exact key, a retired id's replacement, or an Ollama variant. */
function findModelProfile(provider: EmbedderProvider, modelId: string): EmbeddingModelProfile | undefined {
	const profiles = EMBEDDING_MODEL_PROFILES[provider] ?? {}
	const id = RETIRED_EMBEDDING_MODELS[provider]?.[modelId] ?? modelId
	return profiles[id] ?? (provider === "ollama" ? profiles[ollamaProfileKey(id)] : undefined)
}

/** The vector dimension of a model, or undefined for a model without a profile. */
export function getModelDimension(provider: EmbedderProvider, modelId: string): number | undefined {
	return findModelProfile(provider, modelId)?.dimension
}

/** The model's own minimum search score, if its profile has one. */
export function getModelScoreThreshold(provider: EmbedderProvider, modelId: string): number | undefined {
	return findModelProfile(provider, modelId)?.scoreThreshold
}

/** The prefix the model expects in front of a search query, if any. */
export function getModelQueryPrefix(provider: EmbedderProvider, modelId: string): string | undefined {
	return findModelProfile(provider, modelId)?.queryPrefix
}

/** The prefix the model expects in front of indexed code, if any. */
export function getModelDocumentPrefix(provider: EmbedderProvider, modelId: string): string | undefined {
	return findModelProfile(provider, modelId)?.documentPrefix
}

/**
 * Gets the default *specific* embedding model ID based on the provider.
 * Does not include the provider prefix.
 * @param provider The embedder provider.
 * @returns The default specific model ID for the provider (e.g., "text-embedding-3-small").
 */
export function getDefaultModelId(provider: EmbedderProvider): string {
	switch (provider) {
		case "openai":
		case "openai-compatible":
			return "text-embedding-3-small"

		case "ollama":
			return "nomic-embed-text"

		case "gemini":
			return "gemini-embedding-001"

		case "mistral":
			return "codestral-embed-2505"

		case "bedrock":
			return "amazon.titan-embed-text-v2:0"
		case "openrouter":
			return "openai/text-embedding-3-large"

		default:
			// Fallback for unknown providers
			console.warn(`Unknown provider for default model ID: ${provider}. Falling back to OpenAI default.`)
			return "text-embedding-3-small"
	}
}
