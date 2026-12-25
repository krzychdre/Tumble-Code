import * as path from "path"
import fs from "fs/promises"

import { imageFileSize } from "@tumble-code/core"
import { writeFileAtomic } from "@tumble-code/core/fs"
import {
	type ModelInfo,
	type ProviderName,
	type ProviderSettings,
	getModelId,
	providerBaseUrlFields,
} from "@tumble-code/types"

import { getApiErrorStatus } from "../../api/apiErrors"
import { logger } from "../../utils/logging"
import { getCacheDirectoryPath } from "../../utils/storage"
import type { ImageLimits } from "./imageFitRules"

/**
 * A limit learned from a provider's refusal. Nothing ever raises one, and a
 * server's limit changes with its configuration, so it expires.
 */
interface LearnedImageLimit {
	maxImagePixels?: number
	maxImagesPerRequest?: number
	/** The server runs the model without image input. */
	noImages?: true
	learnedAt: number
}

export const LEARNED_IMAGE_LIMIT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** vLLM: the image's tokens do not fit the encoder cache. */
const ENCODER_CACHE_REFUSAL = /(\d+) embedding tokens, which exceeds the pre-allocated encoder cache size (\d+)/
/** vLLM and others: at most this many images per request, 0 when the model is served without image input. */
const IMAGE_COUNT_REFUSAL = /At most (\d+) image\(s\)/
/** OpenAI-compatible servers: the model is served without image/vision support. */
const NO_IMAGES_REFUSAL =
	/(?:does not support image|image inputs? (?:are |is )?not supported|vision (?:is )?not supported)/i

/** The token cell of Qwen-VL and most local vision models: 14 px patches merged 2x2. */
const DEFAULT_IMAGE_PATCH_SIZE = 28

/** Shared by every task of this extension host, so parallel subagents learn once. */
const learned = new Map<string, LearnedImageLimit>()
let storeFile: string

/** Reads `image-limits.json` from the cache folder; called once on activation. */
export async function loadLearnedImageLimits(globalStoragePath: string): Promise<void> {
	storeFile = path.join(await getCacheDirectoryPath(globalStoragePath), "image-limits.json")
	try {
		const stored = JSON.parse(await fs.readFile(storeFile, "utf8")) as Record<string, LearnedImageLimit>
		for (const [key, limit] of Object.entries(stored)) {
			learned.set(key, limit)
		}
	} catch (error) {
		// A cache: an unreadable file is relearned, it must not stop activation.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			logger.warn(`[imageLimits] Ignoring unreadable ${storeFile}:`, error)
		}
	}
}

/** One server and model: the provider, the profile's base URL and the model id. */
function limitKey(apiConfiguration: ProviderSettings): string {
	const provider = apiConfiguration.apiProvider
	const baseUrlField = provider ? providerBaseUrlFields[provider as ProviderName] : undefined
	return JSON.stringify([
		provider,
		baseUrlField ? apiConfiguration[baseUrlField] : undefined,
		getModelId(apiConfiguration),
	])
}

function learnedFor(apiConfiguration: ProviderSettings | undefined): LearnedImageLimit | undefined {
	const limit = apiConfiguration ? learned.get(limitKey(apiConfiguration)) : undefined
	return limit && Date.now() - limit.learnedAt < LEARNED_IMAGE_LIMIT_TTL_MS ? limit : undefined
}

/** Whether the model takes images: its model info says so and its server has not refused them. */
export function modelSeesImages(info: ModelInfo, apiConfiguration: ProviderSettings | undefined): boolean {
	return info.supportsImages === true && !learnedFor(apiConfiguration)?.noImages
}

/** Whether the model info limits the size of an image: then a learned area does not apply. */
function hasSizeLimit(info: ModelInfo): boolean {
	return info.maxImageSide !== undefined || info.maxImagePixels !== undefined || info.maxImageTokens !== undefined
}

/**
 * The limits an image sent to this model must keep: the model info's, else the
 * learned area, and the `maxImageFileSize` byte limit. None for a model that
 * takes no images: its history only gets the format fixed.
 */
export function imageLimitsForModel(
	info: ModelInfo,
	apiConfiguration: ProviderSettings,
	maxImageFileSizeMb: number,
): ImageLimits {
	if (!modelSeesImages(info, apiConfiguration)) {
		return {}
	}
	const { maxImageSide, maxImagePixels, maxImageTokens, imagePatchSize } = info
	return {
		maxImageSide,
		maxImagePixels: hasSizeLimit(info) ? maxImagePixels : learnedFor(apiConfiguration)?.maxImagePixels,
		maxImagePatches: maxImageTokens
			? { size: imagePatchSize ?? DEFAULT_IMAGE_PATCH_SIZE, count: maxImageTokens }
			: undefined,
		maxImageBytes: maxImageFileSizeMb * 1024 * 1024,
	}
}

/** How many images a request to this model may hold: 0 for none, undefined for no limit. The model info's count wins over a learned one. */
export function maxImagesForModel(info: ModelInfo, apiConfiguration: ProviderSettings | undefined): number | undefined {
	if (!modelSeesImages(info, apiConfiguration)) {
		return 0
	}
	return info.maxImagesPerRequest ?? learnedFor(apiConfiguration)?.maxImagesPerRequest
}

/** Pixels of every top-level image block of `messages` (a request also holds reasoning items, which have no content). */
function imagePixels(messages: readonly object[]): number[] {
	return messages.flatMap((message) => {
		const { content } = message as { content?: unknown }
		return Array.isArray(content)
			? content.flatMap((block: { type: string; source?: { type: string; data?: string } }) => {
					const header =
						block.type === "image" && block.source?.type === "base64"
							? imageFileSize(Buffer.from(block.source.data!, "base64"))
							: undefined
					return header ? [header.width * header.height] : []
				})
			: []
	})
}

/**
 * Learns a limit from a refusal whose text names the cause, for the server
 * and model of `apiConfiguration`. `sent` is the request refused. True when a
 * limit was learned: the request is worth sending again, refitted. False when
 * `info` (the model settings) already sets the refused limit: sending the same
 * request again would be refused again, so the error reaches the user.
 */
export async function learnFromImageRefusal(
	error: unknown,
	sent: readonly object[],
	info: ModelInfo,
	apiConfiguration: ProviderSettings,
): Promise<boolean> {
	const message = error instanceof Error ? error.message : ""
	const encoderCache = message.match(ENCODER_CACHE_REFUSAL)
	const imageCount = message.match(IMAGE_COUNT_REFUSAL)
	const noImagesRefusal = NO_IMAGES_REFUSAL.test(message)
	const maxImages = imageCount ? Number(imageCount[1]) : undefined
	const pixels = imagePixels(sent)
	if (
		getApiErrorStatus(error) !== 400 ||
		(!encoderCache && !imageCount && !noImagesRefusal) ||
		pixels.length === 0 ||
		(!noImagesRefusal && encoderCache && hasSizeLimit(info)) ||
		(!noImagesRefusal && !!maxImages && info.maxImagesPerRequest !== undefined)
	) {
		return false
	}
	const previous = learnedFor(apiConfiguration)
	const limit: LearnedImageLimit = { ...previous, learnedAt: Date.now() }
	if (noImagesRefusal || maxImages === 0) {
		limit.noImages = true
	} else if (maxImages !== undefined) {
		limit.maxImagesPerRequest = maxImages
	} else {
		// The refused item's tokens scale with its pixels; it need not be the largest image, so this may take another round.
		const [, tokens, cacheSize] = encoderCache!
		const fitting = Math.floor(((Math.max(...pixels) * Number(cacheSize)) / Number(tokens)) * 0.9)
		limit.maxImagePixels = Math.min(previous?.maxImagePixels ?? fitting, fitting)
	}
	learned.set(limitKey(apiConfiguration), limit)
	try {
		await writeFileAtomic(storeFile, JSON.stringify(Object.fromEntries(learned), null, "\t"))
	} catch (error) {
		logger.warn(`[imageLimits] Could not save ${storeFile}:`, error)
	}
	return true
}
