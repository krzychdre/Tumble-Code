import { getApiErrorStatus } from "../../../api/apiErrors"

/**
 * Messages that say the request did not fit the model's context window, across providers:
 * OpenAI and every server that copies its wording (vLLM, llama.cpp, LM Studio, SGLang,
 * LiteLLM, OpenRouter), Anthropic, Gemini, Bedrock and Mistral. The phrases are specific
 * on purpose, so unrelated 400/413/422 errors and rate-limit messages about
 * "tokens per minute" / TPM do not match.
 */
export const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/\bmaximum\s+context(?:\s+(?:length|window|size))?\b/i,
	/\bmaximum\s+model\s+length\b/i,
	/\bcontext[_ ]length[_ ]exceeded\b/i,
	/\bcontext\s+(?:window|length|size)\s+(?:is\s+|was\s+|has\s+been\s+)?(?:exceeded|full)\b/i,
	/\bcontext\s+(?:is\s+)?too\s+long\b/i,
	/\bcontext\s+(?:the\s+)?overflows?\b/i,
	/\bcontext\s+length\s+of\s+only\s+\d+\s+tokens?\b/i,
	/\bexceeds?\s+(?:the\s+)?(?:available\s+|model'?s?\s+)?(?:maximum\s+)?context(?:\s+(?:window|length|size))?\b/i,
	/\b(?:longer|greater)\s+than\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context\s+(?:window|length|size)\b/i,
	/\bexceeds?\s+n_ctx\b/i,
	/\bn_keep\s*\([^)]+\)\s*>=\s*n_ctx\b/i,
	/\bprompt\s+is\s+too\s+long\b/i,
	/\binput\s+is\s+too\s+long\b/i,
	/\binput\s+token\s+count\b.*exceeds?\b/i,
	/\b(?:input\s*)?tokens?\s+exceed/i,
	/\bexceeds?\s+(?:the\s+)?maximum\s+number\s+of\s+tokens\b/i,
	/\btoo\s+large\s+for\s+model\s+with\s+\d+\s+maximum\s+context\s+length\b/i,
	/\breduce\s+the\s+length\s+of\s+the\s+(?:messages|prompt|input)\b/i,
	/\brequested\s+\d+\s+tokens?\b.*(?:context|maximum)/i,
	/\btoo\s+many\s+(?:input\s+)?tokens?\b/i,
]

export const RATE_LIMIT_PATTERN = /rate.?limit|per min(?:ute)?|\bTPM\b|quota/i

export const CONTEXT_OVERFLOW_STATUSES: ReadonlySet<number> = new Set([400, 413, 422])

function getErrorStatus(err: Record<string, any>): number | undefined {
	const raw =
		getApiErrorStatus(err) ??
		err.error?.status ??
		err.response?.status ??
		(typeof err.code === "number" || (typeof err.code === "string" && /^\d{3}$/.test(err.code))
			? Number(err.code)
			: undefined)
	if (typeof raw === "number") {
		return raw
	}
	if (typeof raw === "string" && /^\d{3}$/.test(raw)) {
		return Number(raw)
	}
	return undefined
}

function getErrorMessage(err: Record<string, any>): string {
	return [err.message, err.error?.message, err.error?.error?.message]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join("\n")
}

export function checkContextWindowExceededError(error: unknown): boolean {
	return (
		checkIsOpenAIContextWindowError(error) ||
		checkIsOpenRouterContextWindowError(error) ||
		checkIsAnthropicContextWindowError(error)
	)
}

function checkIsOpenRouterContextWindowError(error: unknown): boolean {
	try {
		if (!error || typeof error !== "object") {
			return false
		}

		const err = error as Record<string, any>
		const status = getErrorStatus(err)
		if (status === undefined || !CONTEXT_OVERFLOW_STATUSES.has(status)) {
			return false
		}

		const message = getErrorMessage(err)
		if (!message || RATE_LIMIT_PATTERN.test(message)) {
			return false
		}

		return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message))
	} catch {
		return false
	}
}

// Docs: https://platform.openai.com/docs/guides/error-codes/api-errors
function checkIsOpenAIContextWindowError(error: unknown): boolean {
	try {
		if (!error || typeof error !== "object") {
			return false
		}

		const err = error as Record<string, any>

		// Check for LengthFinishReasonError
		if (err.name === "LengthFinishReasonError") {
			return true
		}

		const status = getErrorStatus(err)
		if (status !== undefined && !CONTEXT_OVERFLOW_STATUSES.has(status)) {
			return false
		}

		const message = getErrorMessage(err)
		if (RATE_LIMIT_PATTERN.test(message)) {
			return false
		}

		if (err.code === "context_length_exceeded" || err.error?.code === "context_length_exceeded") {
			return true
		}

		return (
			status !== undefined &&
			Boolean(message) &&
			CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message))
		)
	} catch {
		return false
	}
}

function checkIsAnthropicContextWindowError(response: unknown): boolean {
	try {
		// Type guard to safely access properties
		if (!response || typeof response !== "object") {
			return false
		}

		// Use type assertions with proper checks
		const res = response as Record<string, any>

		// Check for Anthropic-specific error structure with more specific validation
		if (res.error?.error?.type === "invalid_request_error") {
			const message: string = String(res.error?.error?.message || "")

			// More specific patterns for context window errors
			const contextWindowPatterns = [
				/prompt is too long/i,
				/maximum.*tokens/i,
				/context.*too.*long/i,
				/exceeds.*context/i,
				/token.*limit/i,
				/context_length_exceeded/i,
				/max_tokens_to_sample/i,
			]

			// Additional check for Anthropic-specific error codes
			const errorCode = res.error?.error?.code
			if (errorCode === "context_length_exceeded" || errorCode === "invalid_request_error") {
				return contextWindowPatterns.some((pattern) => pattern.test(message))
			}

			return contextWindowPatterns.some((pattern) => pattern.test(message))
		}

		return false
	} catch {
		return false
	}
}
