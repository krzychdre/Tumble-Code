import { EmbedderInfo } from "../interfaces/embedder"
import { GEMINI_MAX_ITEM_TOKENS } from "../constants"
import { HttpError } from "../shared/validation-helpers"
import { getDefaultModelId, RETIRED_EMBEDDING_MODELS } from "../../../shared/embeddingModels"
import { getApiRequestTimeout } from "../../../api/providers/utils/timeout-config"
import { BaseHttpEmbedder, EmbedBatchResult } from "./base-http-embedder"

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"

// The API answers a larger batch with "BatchEmbedContentsRequest.requests: at most 100 requests
// can be in one batch".
const GEMINI_MAX_BATCH_REQUESTS = 100

interface BatchEmbedContentsResponse {
	embeddings: { values: number[] }[]
	usageMetadata?: { promptTokenCount?: number }
}

/**
 * Gemini embedder on the native batchEmbedContents endpoint, one request per text: it returns
 * "the embeddings for each request, in the same order as provided in the batch request", while
 * gemini-embedding-2 turns several inputs of one request into a single aggregated embedding.
 * A retired model id (text-embedding-004) is sent as its replacement.
 */
export class GeminiEmbedder extends BaseHttpEmbedder {
	private readonly apiKey: string

	/**
	 * @param apiKey The Gemini API key
	 * @param modelId The model to use (defaults to gemini-embedding-001)
	 */
	constructor(apiKey: string, modelId?: string) {
		const model = modelId || getDefaultModelId("gemini")
		super({
			defaultModelId: RETIRED_EMBEDDING_MODELS.gemini?.[model] ?? model,
			maxItemTokens: GEMINI_MAX_ITEM_TOKENS,
			maxBatchInputs: GEMINI_MAX_BATCH_REQUESTS,
			profileProvider: "gemini",
			rateLimitKey: GEMINI_BASE_URL,
		})
		this.apiKey = apiKey
	}

	get embedderInfo(): EmbedderInfo {
		return {
			name: "gemini",
		}
	}

	protected get telemetryName(): string {
		return "GeminiEmbedder"
	}

	protected async embedBatch(texts: string[], model: string): Promise<EmbedBatchResult> {
		const response = await fetch(`${GEMINI_BASE_URL}/models/${model}:batchEmbedContents`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
			signal: AbortSignal.timeout(getApiRequestTimeout()),
			body: JSON.stringify({
				requests: texts.map((text) => ({ model: `models/${model}`, content: { parts: [{ text }] } })),
			}),
		})

		if (!response.ok) {
			const error = new Error(`HTTP ${response.status}: ${await response.text()}`) as HttpError
			error.status = response.status
			throw error
		}

		const data = (await response.json()) as BatchEmbedContentsResponse
		const tokens = data.usageMetadata?.promptTokenCount ?? 0
		return {
			embeddings: data.embeddings.map((embedding) => embedding.values),
			usage: { promptTokens: tokens, totalTokens: tokens },
		}
	}
}
