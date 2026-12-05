/**
 * What an input to createEmbeddings is. Asymmetric models embed the two differently: a query
 * gets the model's query prefix (e.g. nomic-embed-code) or, on Bedrock, the query input type of
 * the request; indexed code gets the model's document prefix, if it has one (gemini-embedding-2).
 */
export type EmbeddingInputType = "query" | "document"

/**
 * Interface for code index embedders.
 * Every embedder implements it through BaseHttpEmbedder (embedders/base-http-embedder.ts);
 * embedders/__tests__/embedder-contract.spec.ts checks the contract for all of them.
 */
export interface IEmbedder {
	/**
	 * Creates embeddings for the given texts.
	 * The result holds exactly one vector per input, in input order (callers pair vectors with
	 * code blocks by position), or the call rejects.
	 * @param texts Array of text strings to create embeddings for
	 * @param model Optional model ID to use for embeddings
	 * @param inputType "document" (indexed code, the default) or "query" (a search query)
	 * @returns Promise resolving to an EmbeddingResponse
	 */
	createEmbeddings(texts: string[], model?: string, inputType?: EmbeddingInputType): Promise<EmbeddingResponse>

	/**
	 * Validates the embedder configuration by testing connectivity and credentials.
	 * @returns Promise resolving to validation result with success status and optional error message
	 */
	validateConfiguration(): Promise<EmbedderValidationResult>

	get embedderInfo(): EmbedderInfo
}

/**
 * Outcome of an embedder validation.
 *
 * Validation issues a probe embedding, so implementations can report the vector length the
 * model actually returned. Callers use it to catch a configured dimension that disagrees with
 * the model before indexing starts, otherwise the mismatch only surfaces as a rejected upsert.
 */
export interface EmbedderValidationResult {
	valid: boolean
	error?: string
	/** Length of the probe embedding, when the implementation observed one. */
	dimension?: number
}

export interface EmbeddingResponse {
	embeddings: number[][]
	usage?: {
		promptTokens: number
		totalTokens: number
	}
}

export type AvailableEmbedders =
	"openai" | "ollama" | "openai-compatible" | "gemini" | "mistral" | "bedrock" | "openrouter"

export interface EmbedderInfo {
	name: AvailableEmbedders
}
