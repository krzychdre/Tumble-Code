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
	/** The server runs the model without image input. */
	noImages?: true
	learnedAt: number
}

export const LEARNED_IMAGE_LIMIT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** vLLM: the image's tokens do not fit the encoder cache. */
const ENCODER_CACHE_REFUSAL = /(\d+) embedding tokens, which exceeds the pre-allocated encoder cache size (\d+)/
/** vLLM and others: the model is served without image input. */
const NO_IMAGES_REFUSAL = "At most 0 image(s)"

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

/**
 * The limits an image sent to this model must keep: the documented, the
 * learned and the `maxImageFileSize` byte limit; of two areas the smaller. A
 * documented area counted in patches stays a patch limit: a learned one is
 * plain pixels. None for a model that takes no images: its history only gets
 * the format fixed.
 */
export function imageLimitsForModel(
	info: ModelInfo,
	apiConfiguration: ProviderSettings,
	maxImageFileSizeMb: number,
): ImageLimits {
	if (!modelSeesImages(info, apiConfiguration)) {
		return {}
	}
	const { maxImageSide, maxImagePixels, imagePatchSize } = info
	const areas = [imagePatchSize ? undefined : maxImagePixels, learnedFor(apiConfiguration)?.maxImagePixels].filter(
		(area) => area !== undefined,
	)
	return {
		maxImageSide,
		maxImagePixels: areas.length > 0 ? Math.min(...areas) : undefined,
		maxImagePatches:
			imagePatchSize && maxImagePixels
				? { size: imagePatchSize, count: Math.floor(maxImagePixels / imagePatchSize ** 2) }
				: undefined,
		maxImageBytes: maxImageFileSizeMb * 1024 * 1024,
	}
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
 * limit was learned: the request is worth sending again, refitted.
 */
export async function learnFromImageRefusal(
	error: unknown,
	sent: readonly object[],
	apiConfiguration: ProviderSettings,
): Promise<boolean> {
	const message = error instanceof Error ? error.message : ""
	const encoderCache = message.match(ENCODER_CACHE_REFUSAL)
	const noImages = message.includes(NO_IMAGES_REFUSAL)
	const pixels = imagePixels(sent)
	if (getApiErrorStatus(error) !== 400 || (!encoderCache && !noImages) || pixels.length === 0) {
		return false
	}
	const previous = learnedFor(apiConfiguration)
	const limit: LearnedImageLimit = { ...previous, learnedAt: Date.now() }
	if (noImages) {
		limit.noImages = true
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
