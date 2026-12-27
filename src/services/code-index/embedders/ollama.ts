import { z } from "zod"

import { ApiHandlerOptions } from "@tumble-code/core/browser"
import { EmbedderInfo, EmbedderValidationResult } from "../interfaces"
import { getDefaultModelId } from "../../../shared/embeddingModels"
import { t } from "../../../i18n"
import { withValidationErrorHandling, HttpError } from "../shared/validation-helpers"
import { BaseHttpEmbedder, EmbedBatchResult } from "./base-http-embedder"

// Timeout constants for Ollama API requests
const OLLAMA_EMBEDDING_TIMEOUT_MS = 60000 // 60 seconds for embedding requests
const OLLAMA_VALIDATION_TIMEOUT_MS = 30000 // 30 seconds for validation requests

const OllamaTagsResponseSchema = z.object({
	models: z.array(z.object({ name: z.string().optional() })).optional(),
})

const OllamaEmbedResponseSchema = z.object({
	embeddings: z.array(z.array(z.number())).optional(),
})

function readErrorDetails(error: unknown): { name?: string; code?: string; message?: string } {
	if (typeof error !== "object" || error === null) {
		return {}
	}
	const candidate = error as { name?: unknown; code?: unknown; message?: unknown }
	return {
		name: typeof candidate.name === "string" ? candidate.name : undefined,
		code: typeof candidate.code === "string" ? candidate.code : undefined,
		message: typeof candidate.message === "string" ? candidate.message : undefined,
	}
}

/**
 * Implements the IEmbedder interface using a local Ollama instance.
 * Batching, retry and rate limiting come from BaseHttpEmbedder; validation is Ollama's own,
 * because it first checks that the service runs and the model is installed.
 */
export class CodeIndexOllamaEmbedder extends BaseHttpEmbedder {
	private readonly baseUrl: string

	constructor(options: ApiHandlerOptions) {
		// Normalize the baseUrl by removing all trailing slashes
		const baseUrl = (options.ollamaBaseUrl || "http://localhost:11434").replace(/\/+$/, "")

		super({
			defaultModelId: options.ollamaModelId || getDefaultModelId("ollama"),
			profileProvider: "ollama",
			rateLimitKey: baseUrl,
			reportsUsage: false,
		})

		this.baseUrl = baseUrl
	}

	get embedderInfo(): EmbedderInfo {
		return {
			name: "ollama",
		}
	}

	protected get telemetryName(): string {
		return "OllamaEmbedder"
	}

	protected async embedBatch(texts: string[], model: string): Promise<EmbedBatchResult> {
		// Add timeout to prevent indefinite hanging
		const controller = new AbortController()
		const timeoutId = setTimeout(() => controller.abort(), OLLAMA_EMBEDDING_TIMEOUT_MS)

		let response: Response
		try {
			response = await fetch(`${this.baseUrl}/api/embed`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model,
					input: texts,
				}),
				signal: controller.signal,
			})
		} finally {
			clearTimeout(timeoutId)
		}

		if (!response.ok) {
			let errorBody = t("embeddings:ollama.couldNotReadErrorBody")
			try {
				errorBody = await response.text()
			} catch (e) {
				// Ignore error reading body
			}
			const error = new Error(
				t("embeddings:ollama.requestFailed", {
					status: response.status,
					statusText: response.statusText,
					errorBody,
				}),
			) as HttpError
			// Keep the status so a 429 is retried like everywhere else
			error.status = response.status
			throw error
		}

		const parsed = OllamaEmbedResponseSchema.safeParse(await response.json())
		const embeddings = parsed.success ? parsed.data.embeddings : undefined
		if (!embeddings) {
			throw new Error(t("embeddings:ollama.invalidResponseStructure"))
		}

		return { embeddings }
	}

	protected override formatError(error: unknown): Error {
		const { name, code, message } = readErrorDetails(error)
		if (name === "AbortError") {
			return new Error(t("embeddings:validation.connectionFailed"))
		} else if (message?.includes("fetch failed") || code === "ECONNREFUSED") {
			return new Error(t("embeddings:ollama.serviceNotRunning", { baseUrl: this.baseUrl }))
		} else if (code === "ENOTFOUND") {
			return new Error(t("embeddings:ollama.hostNotFound", { baseUrl: this.baseUrl }))
		}
		return new Error(t("embeddings:ollama.embeddingFailed", { message }))
	}

	/**
	 * Validates the Ollama embedder configuration by checking service availability and model existence
	 * @returns Promise resolving to validation result with success status and optional error message
	 */
	override async validateConfiguration(): Promise<EmbedderValidationResult> {
		return withValidationErrorHandling(
			async () => {
				// First check if Ollama service is running by trying to list models
				const modelsUrl = `${this.baseUrl}/api/tags`

				// Add timeout to prevent indefinite hanging
				const controller = new AbortController()
				const timeoutId = setTimeout(() => controller.abort(), OLLAMA_VALIDATION_TIMEOUT_MS)

				let modelsResponse: Response
				try {
					modelsResponse = await fetch(modelsUrl, {
						method: "GET",
						headers: {
							"Content-Type": "application/json",
						},
						signal: controller.signal,
					})
				} finally {
					clearTimeout(timeoutId)
				}

				if (!modelsResponse.ok) {
					if (modelsResponse.status === 404) {
						return {
							valid: false,
							error: t("embeddings:ollama.serviceNotRunning", { baseUrl: this.baseUrl }),
						}
					}
					return {
						valid: false,
						error: t("embeddings:ollama.serviceUnavailable", {
							baseUrl: this.baseUrl,
							status: modelsResponse.status,
						}),
					}
				}

				// Check if the specific model exists
				const parsedModels = OllamaTagsResponseSchema.safeParse(await modelsResponse.json())
				const models = parsedModels.success ? (parsedModels.data.models ?? []) : []

				// Check both with and without :latest suffix
				const modelExists = models.some((m) => {
					const modelName = m.name || ""
					return (
						modelName === this.defaultModelId ||
						modelName === `${this.defaultModelId}:latest` ||
						modelName === this.defaultModelId.replace(":latest", "")
					)
				})

				if (!modelExists) {
					const availableModels = models.map((m) => m.name).join(", ")
					return {
						valid: false,
						error: t("embeddings:ollama.modelNotFound", {
							modelId: this.defaultModelId,
							availableModels,
						}),
					}
				}

				// Try a test embedding to ensure the model works for embeddings
				const testUrl = `${this.baseUrl}/api/embed`

				// Add timeout for test request too
				const testController = new AbortController()
				const testTimeoutId = setTimeout(() => testController.abort(), OLLAMA_VALIDATION_TIMEOUT_MS)

				let testResponse: Response
				try {
					testResponse = await fetch(testUrl, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							model: this.defaultModelId,
							input: ["test"],
						}),
						signal: testController.signal,
					})
				} finally {
					clearTimeout(testTimeoutId)
				}

				if (!testResponse.ok) {
					return {
						valid: false,
						error: t("embeddings:ollama.modelNotEmbeddingCapable", { modelId: this.defaultModelId }),
					}
				}

				// Report the probe's vector length so a wrong manually-entered dimension is caught
				// here rather than as a rejected upsert halfway through the scan.
				let rawBody: unknown
				try {
					rawBody = await testResponse.json()
				} catch {
					// A model that embeds but answers with an unreadable body still validates.
					return { valid: true }
				}

				const parsedBody = OllamaEmbedResponseSchema.safeParse(rawBody)
				const probe = parsedBody.success ? parsedBody.data.embeddings?.[0] : undefined
				if (!probe || probe.length === 0) {
					// The model answered but returned no vector: indexing would fail on every batch.
					return { valid: false, error: t("embeddings:validation.invalidResponse") }
				}

				return { valid: true, dimension: probe.length }
			},
			"ollama",
			{
				beforeStandardHandling: (error: unknown) => {
					const { name, code, message } = readErrorDetails(error)
					// Handle Ollama-specific connection errors
					// Check for fetch failed errors which indicate Ollama is not running
					if (
						message?.includes("fetch failed") ||
						code === "ECONNREFUSED" ||
						message?.includes("ECONNREFUSED")
					) {
						// Capture telemetry for connection failed error
						this.captureError(error, "validateConfiguration:connectionFailed")
						return {
							valid: false,
							error: t("embeddings:ollama.serviceNotRunning", { baseUrl: this.baseUrl }),
						}
					} else if (code === "ENOTFOUND" || message?.includes("ENOTFOUND")) {
						// Capture telemetry for host not found error
						this.captureError(error, "validateConfiguration:hostNotFound")
						return {
							valid: false,
							error: t("embeddings:ollama.hostNotFound", { baseUrl: this.baseUrl }),
						}
					} else if (name === "AbortError") {
						// Capture telemetry for timeout error
						this.captureError(error, "validateConfiguration:timeout")
						// Handle timeout
						return {
							valid: false,
							error: t("embeddings:validation.connectionFailed"),
						}
					}
					// Let standard handling take over
					return undefined
				},
			},
		)
	}
}
