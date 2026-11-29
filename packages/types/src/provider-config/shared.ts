import { z } from "zod"

import { codebaseIndexProviderSchema } from "../codebase-index.js"
import { modelInfoSchema, reasoningEffortSettingSchema, verbosityLevelsSchema } from "../model.js"

export const sharedProfileSettingsSchema = z
	.object({
		includeMaxTokens: z.boolean().optional(),
		todoListEnabled: z.boolean().optional(),
		enableReasoningEffort: z.boolean().optional(),
		modelTemperature: z.number().nullish(),
		rateLimitSeconds: z.number().optional(),
		consecutiveMistakeLimit: z.number().min(0).optional(),
		maxConcurrentRequests: z.number().int().min(1).optional(),
		slimToolset: z.boolean().optional(),
		slimHidesMcp: z.boolean().optional(),
		compactProfile: z.boolean().optional(),
		strictTools: z.boolean().optional(),
		reasoningEffort: reasoningEffortSettingSchema.optional(),
		modelMaxTokens: z.number().optional(),
		modelMaxThinkingTokens: z.number().optional(),
		verbosity: verbosityLevelsSchema.optional(),
		...codebaseIndexProviderSchema.shape,
	})
	.strict()

export const apiModelConfigSchema = z
	.object({
		apiModelId: z.string().optional(),
	})
	.strict()

export const openAiCompatibleConfigSchema = z
	.object({
		openAiBaseUrl: z.string().optional(),
		// Send the model's earlier reasoning back with every request (interleaved/preserved thinking).
		openAiPreserveReasoning: z.boolean().optional(),
		// Under context pressure, shorten long reasoning blocks of older turns before anything else
		// (only the copy sent to the model). Needs openAiPreserveReasoning.
		openAiTrimOldReasoning: z.boolean().optional(),
		openAiModelId: z.string().optional(),
		openAiCustomModelInfo: modelInfoSchema.nullish(),
		openAiUseAzure: z.boolean().optional(),
		azureApiVersion: z.string().optional(),
		openAiStreamingEnabled: z.boolean().optional(),
		openAiHostHeader: z.string().optional(), // Keep temporarily for backward compatibility during migration.
		openAiHeaders: z.record(z.string(), z.string()).optional(),
	})
	.strict()
