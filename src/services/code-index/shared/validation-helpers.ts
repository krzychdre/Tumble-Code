import { t } from "../../../i18n"
import { serializeThrown } from "../../../utils/errors"

/**
 * Sanitizes error messages by removing sensitive information like file paths and URLs
 * @param errorMessage The error message to sanitize
 * @returns The sanitized error message
 */
export function sanitizeErrorMessage(errorMessage: string): string {
	if (!errorMessage || typeof errorMessage !== "string") {
		return String(errorMessage)
	}

	let sanitized = errorMessage

	// Replace URLs first (http, https, ftp, file protocols)
	// This needs to be done before file paths to avoid partial replacements
	sanitized = sanitized.replace(
		/(?:https?|ftp|file):\/\/(?:localhost|[\w\-.]+)(?::\d+)?(?:\/[\w\-./?&=#]*)?/gi,
		"[REDACTED_URL]",
	)

	// Replace email addresses
	sanitized = sanitized.replace(/[\w\-.]+@[\w\-.]+\.\w+/g, "[REDACTED_EMAIL]")

	// Replace IP addresses (IPv4)
	sanitized = sanitized.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[REDACTED_IP]")

	// Replace file paths in quotes (handles paths with spaces)
	sanitized = sanitized.replace(/"[^"]*(?:\/|\\)[^"]*"/g, '"[REDACTED_PATH]"')

	// Replace file paths (Unix and Windows style)
	// Matches paths like /Users/username/path, C:\Users\path, ./relative/path, ../relative/path
	sanitized = sanitized.replace(
		/(?:\/[\w\-.]+)+(?:\/[\w\-.\s]*)*|(?:[A-Za-z]:\\[\w\-.\\]+)|(?:\.{1,2}\/[\w\-./]+)/g,
		"[REDACTED_PATH]",
	)

	// Replace port numbers that appear after colons (e.g., :11434, :8080)
	// Do this after URLs to avoid double replacement
	sanitized = sanitized.replace(/(?<!REDACTED_URL\]):(\d{2,5})\b/g, ":[REDACTED_PORT]")

	return sanitized
}

/**
 * HTTP error interface for embedder errors
 */
export interface HttpError extends Error {
	status?: number
	response?: {
		status?: number
	}
}

/**
 * Maps HTTP status codes to appropriate error messages
 */
export function getErrorMessageForStatus(
	status: number | undefined,
	embedderType: string,
	errorMessage?: string,
): string | undefined {
	switch (status) {
		case 401:
		case 403:
			return t("embeddings:validation.authenticationFailed")
		case 404:
			// Routers such as llama-swap answer 404 for a model they do not know
			// ("no router for requested model"), while a wrong path gives "404 page not found".
			return embedderType === "openai" || /\bmodel\b/i.test(errorMessage ?? "")
				? t("embeddings:validation.modelNotAvailable")
				: t("embeddings:validation.invalidEndpoint")
		case 429:
			return t("embeddings:validation.serviceUnavailable")
		default:
			if (status && status >= 400 && status < 600) {
				return t("embeddings:validation.configurationError")
			}
			return undefined
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null
}

function readStatus(value: unknown): number | undefined {
	if (!isRecord(value)) {
		return undefined
	}
	if (typeof value.status === "number") {
		return value.status
	}
	if (isRecord(value.response) && typeof value.response.status === "number") {
		return value.response.status
	}
	return undefined
}

function readMessage(value: unknown): string | undefined {
	if (isRecord(value) && typeof value.message === "string" && value.message.length > 0) {
		return value.message
	}
	return undefined
}

/**
 * Extracts status code from various error formats
 */
export function extractStatusCode(error: unknown): number | undefined {
	// Direct or response status property
	const directStatus = readStatus(error)
	if (directStatus) return directStatus

	// Extract from error message (e.g., "HTTP 404: Not Found")
	const message = readMessage(error)
	if (message) {
		const match = message.match(/HTTP (\d+):/)
		if (match) {
			return parseInt(match[1], 10)
		}
	}

	// Use serialize-error as fallback for complex objects
	return readStatus(serializeThrown(error))
}

/**
 * Extracts error message from various error formats
 */
export function extractErrorMessage(error: unknown): string {
	const directMessage = readMessage(error)
	if (directMessage) {
		return directMessage
	}

	if (typeof error === "string") {
		return error
	}

	if (isRecord(error) && "toString" in error) {
		try {
			return String(error)
		} catch {
			return "Unknown error"
		}
	}

	// Use serialize-error as fallback for complex objects
	return readMessage(serializeThrown(error)) ?? "Unknown error"
}

/**
 * Standard validation error handler for embedder configuration validation
 * Returns a consistent error response based on the error type
 */
export function handleValidationError(
	error: unknown,
	embedderType: string,
	customHandlers?: {
		beforeStandardHandling?: (error: unknown) => { valid: boolean; error: string } | undefined
	},
): { valid: boolean; error: string } {
	// Serialize the error to ensure we have access to all properties
	const serializedError = serializeThrown(error)

	// Allow custom handling first (pass original error for backward compatibility)
	if (customHandlers?.beforeStandardHandling) {
		const customResult = customHandlers.beforeStandardHandling(error)
		if (customResult) return customResult
	}

	// Extract status code and error message from serialized error
	const statusCode = extractStatusCode(serializedError)
	const errorMessage = extractErrorMessage(serializedError)

	// Check for status-based errors first
	const statusError = getErrorMessageForStatus(statusCode, embedderType, errorMessage)
	if (statusError) {
		return { valid: false, error: statusError }
	}

	// Check for connection errors
	if (errorMessage) {
		if (
			errorMessage.includes("ENOTFOUND") ||
			errorMessage.includes("ECONNREFUSED") ||
			errorMessage.includes("ETIMEDOUT") ||
			errorMessage === "AbortError" ||
			errorMessage.includes("HTTP 0:") ||
			errorMessage === "No response"
		) {
			return { valid: false, error: t("embeddings:validation.connectionFailed") }
		}

		if (errorMessage.includes("Failed to parse response JSON")) {
			return { valid: false, error: t("embeddings:validation.invalidResponse") }
		}
	}

	// For generic errors, preserve the original error message if it's not a standard one
	if (errorMessage && errorMessage !== "Unknown error") {
		return { valid: false, error: errorMessage }
	}

	// Fallback to generic error
	return { valid: false, error: t("embeddings:validation.configurationError") }
}

/**
 * Wraps an async validation function with standard error handling
 */
export async function withValidationErrorHandling<T extends { valid: boolean; error?: string }>(
	validationFn: () => Promise<T>,
	embedderType: string,
	customHandlers?: Parameters<typeof handleValidationError>[2],
): Promise<T | { valid: boolean; error: string }> {
	try {
		return await validationFn()
	} catch (error) {
		return handleValidationError(error, embedderType, customHandlers)
	}
}

/**
 * Raw signatures that indicate a transient/connection-level failure of the embedder
 * or vector store (as opposed to a permanent misconfiguration like a bad API key or
 * an unknown model). These are matched case-insensitively as substrings.
 */
const TRANSIENT_CONNECTION_SIGNATURES = [
	"ECONNREFUSED",
	"ECONNRESET",
	"ENOTFOUND",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ECONNABORTED",
	"EPIPE",
	"socket hang up",
	"fetch failed",
	"network error",
	"connection error",
	"connection failed",
	"timed out",
	"timeout",
	"HTTP 0:",
	"No response",
] as const

/**
 * Determines whether an error message represents a transient connection failure that
 * is worth retrying automatically (e.g. a local llama.cpp / Ollama / Qdrant server that
 * is temporarily down). Permanent configuration errors (auth, invalid model/endpoint)
 * return false so callers do not retry them forever.
 *
 * Matches both raw network signatures and the localized, user-facing strings produced
 * by {@link handleValidationError} and the vector store, so it works regardless of
 * which layer set the message.
 */
export function isTransientConnectionError(message: string | undefined | null): boolean {
	if (!message || typeof message !== "string") {
		return false
	}

	const haystack = message.toLowerCase()

	if (TRANSIENT_CONNECTION_SIGNATURES.some((sig) => haystack.includes(sig.toLowerCase()))) {
		return true
	}

	// Localized, user-facing messages (current locale) that mean "service unreachable".
	// Non-templated messages are matched in full; the templated Qdrant message is matched
	// on the stable prefix preceding its first interpolation (located via a sentinel), so
	// locale wording is respected without depending on the dynamic URL/error tail.
	const SENTINEL = "\u0001"
	const qdrantMessage = t("embeddings:vectorStore.qdrantConnectionFailed", {
		qdrantUrl: SENTINEL,
		errorMessage: SENTINEL,
	})
	const localizedMatchers = [
		t("embeddings:validation.connectionFailed"),
		t("embeddings:validation.serviceUnavailable"),
		qdrantMessage.split(SENTINEL)[0],
	].map((m) => m.trim().toLowerCase())

	return localizedMatchers.some((matcher) => matcher.length > 0 && haystack.includes(matcher))
}

/**
 * Formats an embedding error message based on the error type and context
 */
export function formatEmbeddingError(error: unknown, maxRetries: number): Error {
	const errorMessage = extractErrorMessage(error)
	const statusCode = extractStatusCode(error)

	if (statusCode === 401) {
		return new Error(t("embeddings:authenticationFailed"))
	} else if (statusCode) {
		return new Error(t("embeddings:failedWithStatus", { attempts: maxRetries, statusCode, errorMessage }))
	} else {
		return new Error(t("embeddings:failedWithError", { attempts: maxRetries, errorMessage }))
	}
}

/**
 * Reports how many dimensions a probe embedding came back with, so callers can compare it
 * against the configured dimension (see service-factory findDimensionMismatch). A string is a
 * base64 embedding, where every value is a 4-byte float; an array is a plain vector.
 * @param embedding The `embedding` field of one embeddings response item
 * @returns The vector length, or undefined if there was no usable embedding
 */
export function measureEmbeddingDimension(embedding: unknown): number | undefined {
	if (typeof embedding === "string") {
		const byteLength = Buffer.from(embedding, "base64").byteLength
		return byteLength >= 4 ? Math.floor(byteLength / 4) : undefined
	}

	return Array.isArray(embedding) && embedding.length > 0 ? embedding.length : undefined
}
