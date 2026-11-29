import type { ModelInfo } from "../model.js"

// https://docs.litellm.ai/
export const litellmDefaultModelId = "claude-sonnet-5-5"

// Claude Sonnet 5.5 prices. The limits stay conservative because this info also stands in
// for any id the proxy has not reported.
export const litellmDefaultModelInfo: ModelInfo = {
	maxTokens: 8192,
	contextWindow: 200_000,
	supportsImages: true,
	supportsPromptCache: true,
	inputPrice: 2.0,
	outputPrice: 10.0,
	cacheWritesPrice: 2.5,
	cacheReadsPrice: 0.1,
}
