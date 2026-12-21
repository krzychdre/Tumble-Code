import type { ModelInfo } from "../model.js"

// Image limits as on the API (OPENAI_ORIGINAL_DETAIL_IMAGES); the other models are not in the vision guide.
import { OPENAI_ORIGINAL_DETAIL_IMAGES } from "./openai.js"

/**
 * OpenAI - ChatGPT Plus/Pro: Sign in with ChatGPT instead of an API key; requests go to
 * https://api.openai.com/v1/responses on the user's ChatGPT plan. The account's
 * `GET /v1/models` lists model ids only, so the limits below stay here and the list
 * only narrows the settings picker.
 */

export type OpenAiCodexModelId = keyof typeof openAiCodexModels

export const openAiCodexDefaultModelId: OpenAiCodexModelId = "gpt-6.2-sol"

/**
 * ChatGPT plan usage rejects `max_output_tokens`, so this provider never sends it
 * (see `src/api/providers/openai-codex.ts`). `maxTokens` here
 * is therefore purely a bookkeeping value: it is what `getModelMaxOutputTokens`
 * reserves out of the context window for the response, which in turn sets the
 * auto-condense/truncation threshold (`contextWindow * 0.9 - reservedTokens`).
 *
 * GPT-5 model IDs bypass the usual 20%-of-context clamp in `getModelMaxOutputTokens`,
 * so the reserve is kept at 20% of the subscription window by hand; otherwise a 128k
 * reserve leaves little usable context and condensing fires almost immediately.
 *
 * Windows, reasoning levels, the default reasoning level (`default_reasoning_level`) and verbosity
 * (support and default) follow the Codex model catalog (openai/codex
 * `codex-rs/models-manager/models.json`, checked 2026-12-21). The system prompt goes in as a
 * `developer` message for every model, as the Codex CLI sends its base instructions
 * (openai/codex `build_responses_request` in `codex-rs/core/src/client.rs`, since #51156).
 */
const SUBSCRIPTION_272K_WINDOW = { contextWindow: 272_000, maxTokens: 54_400 }
const SUBSCRIPTION_500K_WINDOW = { contextWindow: 500_000, maxTokens: 100_000 }

const commonSubscriptionModelInfo = {
	includedTools: ["apply_patch"],
	excludedTools: ["apply_diff", "write_to_file"],
	supportsImages: true,
	supportsPromptCache: true,
	// Codex offers no `none` level, and this provider omits `none` from the request.
	supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
	requiredReasoningEffort: true,
	inputPrice: 0,
	outputPrice: 0,
	supportsTemperature: false,
	supportsVerbosity: true,
	defaultVerbosity: "low",
	systemPromptAsDeveloperMessage: true,
} satisfies Partial<ModelInfo>

/** Models currently documented for Codex with ChatGPT sign-in. */
export const openAiCodexModels = {
	"gpt-6.2-sol": {
		...commonSubscriptionModelInfo,
		...SUBSCRIPTION_500K_WINDOW,
		reasoningEffort: "low",
		description:
			"GPT-6.2 Sol: Recommended model for everyday coding, writing, and work across several sources via ChatGPT subscription",
	},
	"gpt-6.3-astra": {
		...commonSubscriptionModelInfo,
		...SUBSCRIPTION_272K_WINDOW,
		reasoningEffort: "low",
		description: "GPT-6.3 Astra: Most capable model for the hardest end-to-end work via ChatGPT subscription",
	},
	"gpt-6.2-astra": {
		...commonSubscriptionModelInfo,
		...SUBSCRIPTION_272K_WINDOW,
		reasoningEffort: "low",
		description:
			"GPT-6.2 Astra: Previous generation model for complex coding and professional work via ChatGPT subscription",
	},
	"gpt-6.1-sol": {
		...commonSubscriptionModelInfo,
		...SUBSCRIPTION_500K_WINDOW,
		reasoningEffort: "low",
		description: "GPT-6.1 Sol: Previous generation model for coding and everyday work via ChatGPT subscription",
	},
	"gpt-6.1-terra": {
		...commonSubscriptionModelInfo,
		...SUBSCRIPTION_500K_WINDOW,
		reasoningEffort: "low",
		description:
			"GPT-6.1 Terra: Efficient model for writing, visual understanding, and computer use via ChatGPT subscription",
	},
	"gpt-6-astra": {
		...commonSubscriptionModelInfo,
		...OPENAI_ORIGINAL_DETAIL_IMAGES,
		...SUBSCRIPTION_272K_WINDOW,
		reasoningEffort: "low",
		description:
			"GPT-6 Astra: Previous generation model for complex coding and professional work via ChatGPT subscription",
	},
	"gpt-6-sol": {
		...commonSubscriptionModelInfo,
		...SUBSCRIPTION_272K_WINDOW,
		reasoningEffort: "medium",
		description: "GPT-6 Sol: Legacy model for coding and everyday work via ChatGPT subscription",
	},
	"gpt-6-luna": {
		...commonSubscriptionModelInfo,
		...SUBSCRIPTION_272K_WINDOW,
		reasoningEffort: "medium",
		description: "GPT-6 Luna: Fast model for clear, repeatable, high-volume work via ChatGPT subscription",
	},
	"gpt-5.6-sol": {
		...commonSubscriptionModelInfo,
		...OPENAI_ORIGINAL_DETAIL_IMAGES,
		...SUBSCRIPTION_272K_WINDOW,
		reasoningEffort: "low",
		description:
			"GPT-5.6 Sol: Legacy model for coding and everyday work via ChatGPT subscription. Deprecated: removed from the Codex picker on Dec 2, 2026, Codex switches threads automatically from Dec 23, 2026; use gpt-6.2-sol instead.",
		deprecated: true,
	},
	"gpt-5.6-terra": {
		...commonSubscriptionModelInfo,
		...OPENAI_ORIGINAL_DETAIL_IMAGES,
		...SUBSCRIPTION_272K_WINDOW,
		reasoningEffort: "medium",
		description:
			"GPT-5.6 Terra: Legacy balanced model for agentic coding via ChatGPT subscription. Deprecated: removed from the Codex picker on Dec 2, 2026, Codex switches threads automatically from Dec 23, 2026; use gpt-6.1-terra instead.",
		deprecated: true,
	},
	"gpt-5.6-luna": {
		...commonSubscriptionModelInfo,
		...OPENAI_ORIGINAL_DETAIL_IMAGES,
		...SUBSCRIPTION_272K_WINDOW,
		reasoningEffort: "medium",
		description: "GPT-5.6 Luna: Legacy fast model for simpler tasks via ChatGPT subscription",
	},
} as const satisfies Record<string, ModelInfo>
