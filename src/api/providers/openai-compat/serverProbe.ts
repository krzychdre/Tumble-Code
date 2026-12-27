import axios from "axios"

import type { OpenAiCompatibleServerProbeRequest, OpenAiCompatibleServerProbeResult } from "@tumble-code/types"

import { DEFAULT_HEADERS } from "../constants"
import { CONTROL_REQUEST_TIMEOUT_MS } from "../utils/timeout-config"

type ProbeServerKind = Extract<OpenAiCompatibleServerProbeResult, { ok: true }>["serverKind"]

interface ModelEntry {
	id?: unknown
	max_model_len?: unknown
	loaded_context_length?: unknown
	max_context_length?: unknown
	meta?: {
		n_ctx_train?: unknown
	}
	capabilities?: {
		vision?: unknown
	}
	modalities?: {
		vision?: unknown
	}
}

interface PropsResponse {
	default_generation_settings?: {
		n_ctx?: unknown
	}
	modalities?: {
		vision?: unknown
	}
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function buildProbeUrls(baseUrl: string): { modelsUrl: string; propsUrl: string } {
	const modelsParsed = new URL(baseUrl)
	modelsParsed.pathname = `${modelsParsed.pathname.replace(/\/+$/, "")}/models`

	const propsParsed = new URL(baseUrl)
	const strippedPath = propsParsed.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "")
	propsParsed.pathname = `${strippedPath}/props`

	return {
		modelsUrl: modelsParsed.toString(),
		propsUrl: propsParsed.toString(),
	}
}

function selectModelEntry(data: unknown, modelId?: string): ModelEntry | undefined {
	if (!isPlainObject(data) || !Array.isArray(data.data)) {
		return undefined
	}

	const entries = data.data.filter(isPlainObject) as ModelEntry[]
	const targetModelId = modelId?.trim()

	if (targetModelId) {
		const exact = entries.find((entry) => entry.id === targetModelId)
		if (exact) {
			return exact
		}
	}

	return entries.length === 1 ? entries[0] : undefined
}

function formatError(reason: unknown): string {
	if (axios.isAxiosError(reason)) {
		if (reason.response?.status) {
			const statusText = reason.response.statusText ? ` ${reason.response.statusText}` : ""
			return `HTTP ${reason.response.status}${statusText}`
		}
		if (reason.message) {
			return reason.message
		}
	}

	if (reason instanceof Error && reason.message) {
		return reason.message
	}

	return "Unable to reach server"
}

export async function probeOpenAiCompatibleServer(
	request: Omit<OpenAiCompatibleServerProbeRequest, "requestId">,
): Promise<OpenAiCompatibleServerProbeResult> {
	const trimmedBaseUrl = request.baseUrl?.trim() ?? ""
	if (!trimmedBaseUrl || !URL.canParse(trimmedBaseUrl)) {
		return { ok: false, error: "Invalid base URL" }
	}

	const { modelsUrl, propsUrl } = buildProbeUrls(trimmedBaseUrl)
	const headers: Record<string, string> = {
		...DEFAULT_HEADERS,
		...(request.headers ?? {}),
	}

	if (request.apiKey) {
		headers["Authorization"] = `Bearer ${request.apiKey}`
	}

	const config = {
		timeout: CONTROL_REQUEST_TIMEOUT_MS,
		headers,
	}

	const [modelsResult, propsResult] = await Promise.allSettled([
		axios.get(modelsUrl, config),
		axios.get(propsUrl, config),
	])

	if (modelsResult.status === "rejected" && propsResult.status === "rejected") {
		return { ok: false, error: formatError(modelsResult.reason) }
	}

	let modelContextWindow: number | undefined
	let modelSupportsImages: boolean | undefined
	let modelServerKind: ProbeServerKind
	let detectedModelId: string | undefined

	if (modelsResult.status === "fulfilled") {
		const entry = selectModelEntry(modelsResult.value.data, request.modelId)
		if (entry) {
			if (typeof entry.id === "string" && entry.id.trim()) {
				detectedModelId = entry.id
			}

			const vllmCtx = positiveInt(entry.max_model_len)
			const lmStudioCtx = positiveInt(entry.loaded_context_length) ?? positiveInt(entry.max_context_length)
			const llamaTrainCtx = positiveInt(entry.meta?.n_ctx_train)

			if (vllmCtx !== undefined) {
				modelContextWindow = vllmCtx
				modelServerKind = "vllm"
			} else if (lmStudioCtx !== undefined) {
				modelContextWindow = lmStudioCtx
				modelServerKind = "lmstudio"
			} else if (llamaTrainCtx !== undefined) {
				modelContextWindow = llamaTrainCtx
				modelServerKind = "llama.cpp"
			}

			if (entry.capabilities?.vision === true || entry.modalities?.vision === true) {
				modelSupportsImages = true
			}
		}
	}

	let propsContextWindow: number | undefined
	let propsSupportsImages: boolean | undefined
	let isLlamaCppProps = false

	if (propsResult.status === "fulfilled" && isPlainObject(propsResult.value.data)) {
		const propsData = propsResult.value.data as PropsResponse
		propsContextWindow = positiveInt(propsData.default_generation_settings?.n_ctx)
		if (typeof propsData.modalities?.vision === "boolean") {
			propsSupportsImages = propsData.modalities.vision
		}
		isLlamaCppProps = propsContextWindow !== undefined || propsSupportsImages !== undefined
	}

	const contextWindow = propsContextWindow ?? modelContextWindow
	const supportsImages = propsSupportsImages ?? modelSupportsImages
	const serverKind: ProbeServerKind = isLlamaCppProps
		? "llama.cpp"
		: (modelServerKind ?? (modelsResult.status === "fulfilled" ? "openai-compatible" : undefined))

	return {
		ok: true,
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(supportsImages !== undefined ? { supportsImages } : {}),
		...(serverKind !== undefined ? { serverKind } : {}),
		...(detectedModelId !== undefined ? { detectedModelId } : {}),
	}
}
