import { OpenAICompatibleEmbedder } from "./openai-compatible"
import { EmbedderInfo } from "../interfaces/embedder"
import { GEMINI_MAX_ITEM_TOKENS } from "../constants"
import { RETIRED_EMBEDDING_MODELS } from "../../../shared/embeddingModels"

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/"
const DEFAULT_MODEL = "gemini-embedding-001"

/**
 * Gemini embedder: the OpenAI-compatible embedder pointed at Google's OpenAI-compatible
 * Gemini endpoint, with Gemini's smaller per-item token limit.
 * A retired model id (text-embedding-004) is sent as its replacement.
 */
export class GeminiEmbedder extends OpenAICompatibleEmbedder {
	/**
	 * Creates a new Gemini embedder
	 * @param apiKey The Gemini API key for authentication
	 * @param modelId The model ID to use (defaults to gemini-embedding-001)
	 */
	constructor(apiKey: string, modelId?: string) {
		const model = modelId || DEFAULT_MODEL
		super(GEMINI_BASE_URL, apiKey, RETIRED_EMBEDDING_MODELS.gemini?.[model] ?? model, GEMINI_MAX_ITEM_TOKENS)
	}

	override get embedderInfo(): EmbedderInfo {
		return {
			name: "gemini",
		}
	}

	protected override get telemetryName(): string {
		return "GeminiEmbedder"
	}
}
