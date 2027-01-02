import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	type ReasoningEffortExtended,
	ApiProviderError,
	providerModelDefinitions,
	resolveCatalogModel,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import type { ApiHandlerOptions } from "@tumble-code/core/browser"

import { ApiStream } from "../transform/stream"
import { getModelParams } from "../transform/model-params"

import { BaseProvider } from "./base-provider"
import { handleProviderError } from "./utils/error-handler"
import { getApiErrorStatus } from "../apiErrors"
import type { CompletionResult, SingleCompletionHandler, ApiHandlerCreateMessageMetadata } from "../index"
import {
	CHATGPT_PLAN_API_BASE_URL,
	CHATGPT_USAGE_SETTINGS_URL,
	openAiCodexOAuthManager,
} from "../../integrations/openai-codex/oauth"
import { t } from "../../i18n"
import {
	REFUSAL_TEXT_PREFIX,
	ResponsesApiCore,
	type ResponsesApiErrorTexts,
	type ResponsesApiStreamState,
} from "./responses-api/core"
import {
	buildResponsesApiRequestBody,
	responsesApiUserAgent,
	responsesApiVerbosity,
	toResponsesApiInput,
} from "./responses-api/request"
import { wireCaptureFetch } from "./utils/wire-capture"

export type OpenAiCodexModel = ReturnType<OpenAiCodexHandler["getModel"]>

/**
 * The documented ChatGPT plan usage error codes and the key of their text under
 * `common:errors.openAiCodex.plan` (siwc/token-sharing-open-source/errors-and-recovery).
 */
const PLAN_ERROR_TEXT_KEYS: Record<string, string> = {
	subscription_sharing_user_not_eligible: "userNotEligible",
	subscription_sharing_usage_limit_exceeded: "usageLimitExceeded",
	subscription_sharing_usage_unavailable: "usageUnavailable",
	subscription_sharing_unsupported_capability: "unsupportedCapability",
	subscription_sharing_route_not_supported: "routeNotSupported",
	subscription_sharing_invalid_user: "invalidUser",
	chatpass_v2_scope_not_authorized: "scopeNotAuthorized",
	chatpass_v2_invalid_authorization_context: "scopeNotAuthorized",
	subscription_sharing_user_unavailable: "userUnavailable",
}

/**
 * An error with a documented plan usage code gets its recovery text, followed by the code and
 * the request id; the HTTP status stays on it for the retry logic. Other errors pass unchanged.
 */
function withPlanErrorText(error: unknown): unknown {
	const { code, param, status, requestID } = error as {
		code?: unknown
		param?: unknown
		status?: number
		requestID?: string | null
	}
	const key = typeof code === "string" ? PLAN_ERROR_TEXT_KEYS[code] : undefined
	if (!key) {
		return error
	}
	const text = t(`common:errors.openAiCodex.plan.${key}`, { param, url: CHATGPT_USAGE_SETTINGS_URL })
	const reference = requestID ? `${code}, request ${requestID}` : code
	return Object.assign(new Error(`${text} (${reference})`), { status })
}

const CODEX_ERROR_TEXTS: ResponsesApiErrorTexts = {
	httpError: (status) => {
		switch (status) {
			case 400:
				return t("common:errors.openAiCodex.invalidRequest")
			case 401:
				return t("common:errors.openAiCodex.authenticationFailed")
			case 403:
				return t("common:errors.openAiCodex.accessDenied")
			case 404:
				return t("common:errors.openAiCodex.endpointNotFound")
			case 429:
				return t("common:errors.openAiCodex.rateLimitExceeded")
			case 500:
			case 502:
			case 503:
				return t("common:errors.openAiCodex.serviceError")
			default:
				return t("common:errors.openAiCodex.genericError", { status })
		}
	},
	get noResponseBody() {
		return t("common:errors.openAiCodex.noResponseBody")
	},
	ownTextMarker: "Codex API",
	connectionFailed: (message) => t("common:errors.openAiCodex.connectionFailed", { message }),
	get unexpectedConnectionError() {
		return t("common:errors.openAiCodex.unexpectedConnectionError")
	},
	streamErrorEvent: (message) => t("common:errors.openAiCodex.apiError", { message }),
	responseFailed: (message) => t("common:errors.openAiCodex.responseFailed", { message }),
	streamProcessingError: (message) => t("common:errors.openAiCodex.streamProcessingError", { message }),
	get unexpectedStreamError() {
		return t("common:errors.openAiCodex.unexpectedStreamError")
	},
}

/**
 * The Responses API on the user's ChatGPT plan: the OAuth access token of Sign in with ChatGPT
 * as the Bearer, no per-token cost, and the preview's request limits (siwc/token-sharing-open-source):
 * `store: false`, `stream: true`, and none of `max_output_tokens`, `temperature`, `metadata` or
 * `prompt_cache_retention`.
 */
export class OpenAiCodexHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	private readonly providerName = "OpenAI Codex"
	private client?: OpenAI
	// Responses API plumbing shared with OpenAI Native. Subscription: no per-token cost.
	private readonly core = new ResponsesApiCore({
		providerName: this.providerName,
		texts: CODEX_ERROR_TEXTS,
		totalCost: () => 0,
	})

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		// Clear any prior turn's metadata before async token lookup so a failed/aborted turn never leaks stale data.
		this.core.clearResponseMetadata()
		const model = this.getModel()
		yield* this.handleResponsesApiMessage(model, systemPrompt, messages, metadata, true)
	}

	private async *handleResponsesApiMessage(
		model: OpenAiCodexModel,
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
		recordMetadata: boolean = false,
	): ApiStream {
		// Get access token from OAuth manager
		let accessToken = await openAiCodexOAuthManager.getAccessToken()
		if (!accessToken) {
			throw new Error(t("common:errors.openAiCodex.notAuthenticated"))
		}

		// The preview rejects max_output_tokens, so it is not sent; the reasoning summary always is.
		const requestBody = buildResponsesApiRequestBody({
			modelId: model.id,
			info: model.info,
			input: toResponsesApiInput(messages),
			systemPrompt,
			reasoningEffort: this.getReasoningEffort(model),
			reasoningSummary: true,
			includeEncryptedReasoning: true,
			settings: responsesApiVerbosity(model.info, model.verbosity),
			metadata,
			profile: this.options,
		})

		// Make the request with retry on auth failure
		for (let attempt = 0; attempt < 2; attempt++) {
			const state = this.core.createState()
			try {
				yield* this.executeRequest(requestBody, model, accessToken, state, metadata)
				return
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				const isAuthFailure =
					getApiErrorStatus(error) === 401 ||
					/unauthorized|invalid token|not authenticated|authentication|401/i.test(message)

				// Only retry while nothing has come back yet (see ResponsesApiCore.sawSdkEvent).
				if (attempt === 0 && isAuthFailure && !state.sawSdkEventInResponse) {
					// Force refresh the token for retry
					const refreshed = await openAiCodexOAuthManager.forceRefreshAccessToken()
					if (!refreshed) {
						// Keeps the 401 of the failed request as `status`.
						throw handleProviderError(error, this.providerName, {
							messageTransformer: () => t("common:errors.openAiCodex.notAuthenticated"),
						})
					}
					accessToken = refreshed
					continue
				}
				throw withPlanErrorText(error)
			} finally {
				if (recordMetadata) {
					this.core.recordResponseMetadata(state)
				}
			}
		}
	}

	private executeRequest(
		requestBody: any,
		model: OpenAiCodexModel,
		accessToken: string,
		state: ResponsesApiStreamState,
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const headers = { "User-Agent": responsesApiUserAgent() }

		return this.core.streamRequest({
			body: requestBody,
			modelId: model.id,
			info: model.info,
			signal: metadata?.signal,
			state,
			openSdkStream: async (body, signal) => {
				// Tests inject a client; otherwise one is created per request. Authorization
				// is the SDK apiKey.
				const client =
					this.client ??
					new OpenAI({
						apiKey: accessToken,
						baseURL: CHATGPT_PLAN_API_BASE_URL,
						defaultHeaders: headers,
						timeout: this.timeoutMs,
						// The documented plan usage errors say when to retry; the SDK must not on its own.
						maxRetries: 0,
						fetch: wireCaptureFetch,
					})
				// The body is a plain record (fields the SDK overloads do not know), so the call is untyped on purpose.
				return (client as any).responses.create(body, { signal })
			},
			fallbackRequest: async () => ({
				url: `${CHATGPT_PLAN_API_BASE_URL}/responses`,
				headers: { Authorization: `Bearer ${accessToken}`, ...headers },
				body: requestBody,
			}),
		})
	}

	/**
	 * Cancels the in-flight request (the Stop button, via Task.cancelCurrentRequest).
	 *
	 * There is no long-lived client to destroy: a client is created per request.
	 */
	cancelRequest(): void {
		this.core.cancel()
	}

	private getReasoningEffort(model: OpenAiCodexModel): ReasoningEffortExtended | undefined {
		const supported = model.info.supportsReasoningEffort
		if (!supported) {
			return undefined
		}
		const fallback = model.info.reasoningEffort
		const selected = this.options.reasoningEffort ?? fallback
		if (!selected || selected === "disable" || selected === "none") {
			return undefined
		}
		if (Array.isArray(supported) && !supported.includes(selected)) {
			const fallbackEffort = fallback as ReasoningEffortExtended | "disable" | undefined
			return fallbackEffort &&
				fallbackEffort !== "disable" &&
				fallbackEffort !== "none" &&
				supported.includes(fallbackEffort)
				? fallbackEffort
				: undefined
		}
		return selected
	}

	override getModel() {
		const { id, info } = resolveCatalogModel(this.options.apiModelId, providerModelDefinitions["openai-codex"])

		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: 0,
		})

		return { id, info, ...params }
	}

	getEncryptedContent(): { encrypted_content: string; id?: string } | undefined {
		return this.core.getEncryptedContent()
	}

	getResponseId(): string | undefined {
		return this.core.getResponseId()
	}

	async completePrompt(prompt: string): Promise<string> {
		return (await this.completePromptWithUsage(prompt)).text
	}

	/**
	 * The preview accepts only streaming requests, so a one-shot completion is the streaming
	 * request with its text chunks joined. Reusing `handleResponsesApiMessage` also reuses the
	 * OAuth refresh-and-retry and the SDK-then-SSE fallback.
	 */
	async completePromptWithUsage(
		prompt: string,
		options?: { signal?: AbortSignal; reasoning?: "default" | "low" },
	): Promise<CompletionResult> {
		try {
			const model = this.getModel()
			let text = ""
			let usage: CompletionResult["usage"]

			const metadata = options?.signal ? { taskId: "", signal: options.signal } : undefined
			for await (const chunk of this.handleResponsesApiMessage(
				model,
				"",
				[{ role: "user", content: prompt }],
				metadata,
			)) {
				// Only the answer is wanted: reasoning is dropped, and so are refusals, which
				// are streamed as text for the chat but are not an answer.
				if (chunk.type === "text" && !chunk.text.startsWith(REFUSAL_TEXT_PREFIX)) {
					text += chunk.text
				} else if (chunk.type === "usage") {
					usage = {
						inputTokens: chunk.inputTokens,
						outputTokens: chunk.outputTokens,
						...(chunk.cacheReadTokens ? { cacheReadTokens: chunk.cacheReadTokens } : {}),
					}
				}
			}

			return { text, usage }
		} catch (error) {
			const errorModel = this.getModel()
			const errorMessage = error instanceof Error ? error.message : String(error)
			const apiError = new ApiProviderError(errorMessage, this.providerName, errorModel.id, "completePrompt")
			TelemetryService.instance.captureException(apiError)

			throw handleProviderError(error, this.providerName, {
				messageTransformer: (msg) => t("common:errors.openAiCodex.completionError", { message: msg }),
			})
		}
	}
}
