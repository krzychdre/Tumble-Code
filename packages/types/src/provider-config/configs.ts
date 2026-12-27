import { z } from "zod"

import { serviceTierSchema } from "../model.js"
import { QWEN_CODE_CHINA_BASE_URL, QWEN_CODE_INTERNATIONAL_BASE_URL } from "../providers/qwen-code.js"
import { apiModelConfigSchema, openAiCompatibleConfigSchema } from "./shared.js"

export const anthropicConfigSchema = apiModelConfigSchema.extend({
	anthropicBaseUrl: z.string().optional(),
	anthropicUseAuthToken: z.boolean().optional(),
})

export const openRouterConfigSchema = z
	.object({
		openRouterModelId: z.string().optional(),
		openRouterBaseUrl: z.string().optional(),
		openRouterSpecificProvider: z.string().optional(),
	})
	.strict()

export const bedrockConfigSchema = apiModelConfigSchema.extend({
	awsRegion: z.string().optional(),
	awsUseCrossRegionInference: z.boolean().optional(),
	awsUseGlobalInference: z.boolean().optional(), // Enable Global Inference profile routing when supported
	awsUsePromptCache: z.boolean().optional(),
	awsProfile: z.string().optional(),
	awsUseProfile: z.boolean().optional(),
	awsUseApiKey: z.boolean().optional(),
	awsCustomArn: z.string().optional(),
	awsModelContextWindow: z.number().optional(),
	awsBedrockEndpointEnabled: z.boolean().optional(),
	awsBedrockEndpoint: z.string().optional(),
	awsBedrockServiceTier: z.enum(["STANDARD", "FLEX", "PRIORITY"]).optional(), // AWS Bedrock service tier selection
})

export const vertexConfigSchema = apiModelConfigSchema.extend({
	vertexKeyFile: z.string().optional(),
	vertexProjectId: z.string().optional(),
	vertexRegion: z.string().optional(),
})

// `apiModelId` is not the field the openai handler reads (that is
// `openAiModelId`), but the settings UI mirrors the selected model id into it
// for every provider, so stored openai profiles carry it and the strict config
// must keep accepting it.
export const openAiConfigSchema = openAiCompatibleConfigSchema.extend({ apiModelId: z.string().optional() })

export const ollamaConfigSchema = z
	.object({
		ollamaModelId: z.string().optional(),
		ollamaBaseUrl: z.string().optional(),
		ollamaNumCtx: z.number().int().min(128).optional(),
		openAiPreserveReasoning: z.boolean().optional(),
		openAiTrimOldReasoning: z.boolean().optional(),
	})
	.strict()

export const vsCodeLmConfigSchema = z
	.object({
		vsCodeLmModelSelector: z
			.object({
				vendor: z.string().optional(),
				family: z.string().optional(),
				version: z.string().optional(),
				id: z.string().optional(),
			})
			.optional(),
	})
	.strict()

export const lmStudioConfigSchema = z
	.object({
		lmStudioModelId: z.string().optional(),
		lmStudioBaseUrl: z.string().optional(),
		lmStudioDraftModelId: z.string().optional(),
		lmStudioSpeculativeDecodingEnabled: z.boolean().optional(),
		openAiPreserveReasoning: z.boolean().optional(),
		openAiTrimOldReasoning: z.boolean().optional(),
	})
	.strict()

export const geminiConfigSchema = apiModelConfigSchema.extend({ googleGeminiBaseUrl: z.string().optional() })

export const openAiCodexConfigSchema = apiModelConfigSchema

export const openAiNativeConfigSchema = apiModelConfigSchema.extend({
	openAiNativeBaseUrl: z.string().optional(),
	// OpenAI Responses API service tier for openai-native provider only.
	// UI should only expose this when the selected model supports flex/priority.
	openAiNativeServiceTier: serviceTierSchema.optional(),
})

export const mistralConfigSchema = apiModelConfigSchema.extend({ mistralCodestralUrl: z.string().optional() })
export const deepSeekConfigSchema = apiModelConfigSchema.extend({ deepSeekBaseUrl: z.string().optional() })
export const moonshotConfigSchema = apiModelConfigSchema.extend({
	moonshotBaseUrl: z
		.union([z.literal("https://api.moonshot.ai/v1"), z.literal("https://api.moonshot.cn/v1")])
		.optional(),
})
export const minimaxConfigSchema = apiModelConfigSchema.extend({
	minimaxBaseUrl: z
		.union([z.literal("https://api.minimax.io/v1"), z.literal("https://api.minimaxi.com/v1")])
		.optional(),
})
export const fakeAiConfigSchema = z.object({ fakeAi: z.unknown().optional() }).strict()
export const xaiConfigSchema = apiModelConfigSchema
export const litellmConfigSchema = z
	.object({
		litellmBaseUrl: z.string().optional(),
		litellmModelId: z.string().optional(),
		litellmUsePromptCache: z.boolean().optional(),
	})
	.strict()

export const zaiApiLineSchema = z.enum(["international_coding", "china_coding", "international_api", "china_api"])

export type ZaiApiLine = z.infer<typeof zaiApiLineSchema>

export const zaiConfigSchema = apiModelConfigSchema.extend({ zaiApiLine: zaiApiLineSchema.optional() })
export const qwenCodeConfigSchema = apiModelConfigSchema.extend({
	qwenCodeBaseUrl: z.enum([QWEN_CODE_INTERNATIONAL_BASE_URL, QWEN_CODE_CHINA_BASE_URL]).optional(),
})
