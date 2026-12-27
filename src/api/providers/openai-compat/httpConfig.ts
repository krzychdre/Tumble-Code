import { DEFAULT_HEADERS } from "../constants"
import { CONTROL_REQUEST_TIMEOUT_MS } from "../utils/timeout-config"

interface OpenAiCompatHttpConfig {
	timeout: number
	headers: Record<string, string>
}

export function buildOpenAiCompatRequestConfig(
	apiKey?: string,
	customHeaders?: Record<string, string>,
): OpenAiCompatHttpConfig {
	const headers: Record<string, string> = {
		...DEFAULT_HEADERS,
		...(customHeaders ?? {}),
	}

	if (apiKey) {
		headers["Authorization"] = `Bearer ${apiKey}`
	}

	return {
		timeout: CONTROL_REQUEST_TIMEOUT_MS,
		headers,
	}
}

export function buildOpenAiCompatModelsUrl(baseUrl: string): string {
	const parsed = new URL(baseUrl)
	parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/models`
	return parsed.toString()
}
