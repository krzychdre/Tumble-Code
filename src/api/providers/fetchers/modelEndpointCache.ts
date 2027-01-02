import * as path from "path"
import fs from "fs/promises"

import NodeCache from "node-cache"
import sanitize from "sanitize-filename"

import type { ModelRecord } from "@tumble-code/types"

import { ContextProxy } from "../../../core/config/ContextProxy"
import type { FetchableModelSourceId } from "@tumble-code/core/browser"
import { getCacheDirectoryPath } from "../../../utils/storage"
import { fileExistsAtPath } from "../../../utils/fs"
import { safeWriteJson } from "@tumble-code/core/fs"
import { getOpenRouterModelEndpoints } from "./openrouter"
import { getModels } from "./modelCache"
import { logger } from "../../../utils/logging"

const memoryCache = new NodeCache({ stdTTL: 5 * 60, checkperiod: 5 * 60 })

const getCacheKey = (router: FetchableModelSourceId, modelId: string, baseUrl?: string) => {
	const normalizedBase = baseUrl?.trim().replace(/\/+$/, "")
	return sanitize(normalizedBase ? `${router}_${normalizedBase}_${modelId}` : `${router}_${modelId}`)
}

// The only place that turns a cache key into a file path, so the write and the
// read fallback can never disagree about which file holds a model's endpoints.
async function getEndpointsFilePath(key: string): Promise<string> {
	const cacheDir = await getCacheDirectoryPath(ContextProxy.instance.globalStorageUri.fsPath)
	return path.join(cacheDir, `${key}_endpoints.json`)
}

async function writeModelEndpoints(key: string, data: ModelRecord) {
	await safeWriteJson(await getEndpointsFilePath(key), data)
}

async function readModelEndpoints(key: string): Promise<ModelRecord | undefined> {
	const filePath = await getEndpointsFilePath(key)
	const exists = await fileExistsAtPath(filePath)
	return exists ? JSON.parse(await fs.readFile(filePath, "utf8")) : undefined
}

export const getModelEndpoints = async ({
	router,
	modelId,
	endpoint,
	baseUrl,
}: {
	router: FetchableModelSourceId
	modelId?: string
	endpoint?: string
	baseUrl?: string
}): Promise<ModelRecord> => {
	// OpenRouter is the only provider that supports model endpoints, but you
	// can see how we'd extend this to other providers in the future.
	if (router !== "openrouter" || !modelId || !endpoint) {
		return {}
	}

	const key = getCacheKey(router, modelId, baseUrl)
	let modelProviders = memoryCache.get<ModelRecord>(key)

	if (modelProviders) {
		return modelProviders
	}

	modelProviders = await getOpenRouterModelEndpoints(modelId, baseUrl ? { openRouterBaseUrl: baseUrl } : undefined)

	// Copy model-level capabilities from the parent model to each endpoint
	// These are capabilities that don't vary by provider (tools, reasoning, etc.)
	if (Object.keys(modelProviders).length > 0) {
		const parentModels = await getModels({ provider: "openrouter", baseUrl })
		const parentModel = parentModels[modelId]

		if (parentModel) {
			// Copy model-level capabilities to all endpoints
			// Clone objects/arrays to avoid shared mutable references
			for (const endpointKey of Object.keys(modelProviders)) {
				modelProviders[endpointKey].supportsReasoningEffort = parentModel.supportsReasoningEffort
				modelProviders[endpointKey].requiredReasoningEffort = parentModel.requiredReasoningEffort
				modelProviders[endpointKey].reasoningEffort = parentModel.reasoningEffort
				modelProviders[endpointKey].preserveReasoning = parentModel.preserveReasoning
				modelProviders[endpointKey].thinkingBlocks = parentModel.thinkingBlocks
				modelProviders[endpointKey].longContextPricing = parentModel.longContextPricing
					? {
							...parentModel.longContextPricing,
							...(parentModel.longContextPricing.appliesToServiceTiers
								? { appliesToServiceTiers: [...parentModel.longContextPricing.appliesToServiceTiers] }
								: {}),
						}
					: undefined
				modelProviders[endpointKey].maxImageSide = parentModel.maxImageSide
				modelProviders[endpointKey].maxImagePixels = parentModel.maxImagePixels
				modelProviders[endpointKey].maxImageTokens = parentModel.maxImageTokens
				modelProviders[endpointKey].imagePatchSize = parentModel.imagePatchSize
				modelProviders[endpointKey].maxImagesPerRequest = parentModel.maxImagesPerRequest
				modelProviders[endpointKey].supportedParameters = parentModel.supportedParameters
					? [...parentModel.supportedParameters]
					: undefined
			}
		}
	}

	if (Object.keys(modelProviders).length > 0) {
		memoryCache.set(key, modelProviders)

		try {
			await writeModelEndpoints(key, modelProviders)
		} catch (error) {
			logger.error(`[getModelProviders] error writing ${key} endpoints to file cache`, error)
		}

		return modelProviders
	}

	try {
		modelProviders = await readModelEndpoints(key)
	} catch (error) {
		logger.error(`[getModelProviders] error reading ${key} endpoints from file cache`, error)
	}

	return modelProviders ?? {}
}
