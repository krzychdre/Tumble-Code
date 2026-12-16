import path from "path"
import * as fs from "fs/promises"
import { encode as encodePng } from "fast-png"
import { GifReader } from "omggif"
import { t } from "../../../i18n"
import prettyBytes from "pretty-bytes"

/**
 * Default maximum allowed image file size in bytes (5MB)
 */
export const DEFAULT_MAX_IMAGE_FILE_SIZE_MB = 5

/**
 * Default maximum total memory usage for all images in a single read operation (20MB)
 * This is a cumulative limit - as each image is processed, its size is added to the total.
 * If including another image would exceed this limit, it will be skipped with a notice.
 * Example: With a 20MB limit, reading 3 images of 8MB, 7MB, and 10MB would process
 * the first two (15MB total) but skip the third to stay under the limit.
 */
export const DEFAULT_MAX_TOTAL_IMAGE_SIZE_MB = 20

/**
 * Supported image formats that can be displayed
 */
export const SUPPORTED_IMAGE_FORMATS = [
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".svg",
	".bmp",
	".ico",
	".tiff",
	".tif",
	".avif",
] as const

export const IMAGE_MIME_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".tiff": "image/tiff",
	".tif": "image/tiff",
	".avif": "image/avif",
}

/**
 * Result of image validation
 */
export interface ImageValidationResult {
	isValid: boolean
	reason?: "size_limit" | "memory_limit" | "unsupported_model"
	notice?: string
	sizeInMB?: number
}

/**
 * Result of image processing
 */
export interface ImageProcessingResult {
	dataUrls: string[]
	sizeInKB: number
	sizeInMB: number
	notice: string
}

/** The image as the model gets it: one data URL, or two stills of an animated GIF. */
export interface ImageForModel {
	dataUrls: string[]
	/** The frame count of an animated GIF, whose first and last frames are `dataUrls`. */
	animatedFrames?: number
}

/** Extensions whose bytes must carry their format's signature: the formats vision providers accept. */
const RASTER_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"])

/** The image format the leading bytes name, whatever the file is called. */
function sniffImageMimeType(bytes: Buffer): string | undefined {
	const head = bytes.subarray(0, 12).toString("latin1")
	if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png"
	if (head.startsWith("\xff\xd8\xff")) return "image/jpeg"
	if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif"
	if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp"
	return undefined
}

// Decoding runs on the extension host's thread at about 180 million pixels a
// second, and a GIF's declared sizes do not depend on its file size.
/** Largest GIF picture or first frame decoded: about 100 MB of RGBA. */
const MAX_GIF_PICTURE_PIXELS = 25_000_000
/** Most frame pixels drawn to compose the last frame: about a second of decoding. */
const MAX_GIF_DRAWN_PIXELS = 200_000_000

/** The GIF's reader, or undefined for a GIF omggif cannot parse (it rejects some valid ones, e.g. with a plain text extension). */
function parseGif(bytes: Buffer): GifReader | undefined {
	try {
		return new GifReader(bytes)
	} catch {
		return undefined
	}
}

/**
 * The first and last frames of an animated GIF as PNGs, each as a viewer shows
 * it: a frame often redraws only part of the picture, so every frame is drawn
 * over the ones before, then disposed as it asks. Only the first frame when
 * composing the last would draw too much; undefined when even the first would.
 */
function gifStills(reader: GifReader): Uint8Array[] | undefined {
	const { width, height } = reader
	const frameCount = reader.numFrames()
	const areas = Array.from({ length: frameCount }, (_, i) => reader.frameInfo(i).width * reader.frameInfo(i).height)
	if (Math.max(width * height, areas[0]) > MAX_GIF_PICTURE_PIXELS) {
		return undefined
	}
	const drawn = areas.reduce((sum, area) => sum + area, 0)
	const last = drawn > MAX_GIF_DRAWN_PIXELS ? 0 : frameCount - 1
	const canvas = new Uint8Array(width * height * 4)
	const frames: Uint8Array[] = []
	for (let i = 0; i <= last; i++) {
		const frame = reader.frameInfo(i)
		const before = frame.disposal === 3 ? canvas.slice() : undefined
		reader.decodeAndBlitFrameRGBA(i, canvas)
		if (i === 0 || i === last) {
			frames.push(encodePng({ width, height, data: canvas, channels: 4 }))
		}
		if (frame.disposal === 2) {
			// Restore to background: viewers clear the frame's area to transparent.
			for (let y = frame.y; y < frame.y + frame.height; y++) {
				canvas.fill(0, (y * width + frame.x) * 4, (y * width + frame.x + frame.width) * 4)
			}
		} else if (before) {
			canvas.set(before)
		}
	}
	return frames
}

/**
 * Reads an image file as the model gets it. The format comes from the bytes,
 * not the name (a downloaded `.png` is often a JPEG, and providers reject a
 * mislabelled one); a raster-named file that is no image at all is refused.
 * Providers reject animated GIFs, so one goes out as still frames (gifStills).
 */
export async function readImageForModel(filePath: string): Promise<ImageForModel> {
	const bytes = await fs.readFile(filePath)
	const ext = path.extname(filePath).toLowerCase()
	const name = path.basename(filePath)
	const sniffed = sniffImageMimeType(bytes)
	if (!sniffed && RASTER_EXTENSIONS.has(ext)) {
		throw new Error(
			`${name} is not a PNG, JPEG, GIF or WebP image (its bytes match none of them), so it was not sent to the model.`,
		)
	}
	const reader = sniffed === "image/gif" ? parseGif(bytes) : undefined
	if (reader && reader.numFrames() > 1) {
		const stills = gifStills(reader)
		if (!stills) {
			throw new Error(
				`${name} is an animated GIF too large to turn into still images, so it was not sent to the model.`,
			)
		}
		const dataUrls = stills.map((png) => `data:image/png;base64,${Buffer.from(png).toString("base64")}`)
		return { dataUrls, animatedFrames: reader.numFrames() }
	}
	const mimeType = sniffed ?? IMAGE_MIME_TYPES[ext]
	return { dataUrls: [`data:${mimeType};base64,${bytes.toString("base64")}`] }
}

/**
 * Checks if a file extension is a supported image format
 */
export function isSupportedImageFormat(extension: string): boolean {
	return SUPPORTED_IMAGE_FORMATS.includes(extension.toLowerCase() as (typeof SUPPORTED_IMAGE_FORMATS)[number])
}

/**
 * A mode (other than the current one) that runs on a model which can see
 * images, because an image-capable provider profile is pinned to it.
 */
export interface ImageCapableMode {
	slug: string
	modelId: string
}

/**
 * The model-facing notice for an image the current model cannot see. It names
 * the modes that can see images, or says plainly that none can: a weak model
 * told only "delegate if a vision-capable mode exists" guesses a mode and
 * delegates to another text-only one, which does the same, without end.
 */
function buildUnsupportedImageNotice(imageCapableModes: ImageCapableMode[]): string {
	const intro = "Image file detected but the current model does not support images, so the image was not loaded."

	if (imageCapableModes.length === 0) {
		return (
			`${intro} No other mode in this setup runs on a model that can see images. ` +
			"Do NOT delegate this image with the new_task tool: any other mode would hit the same limit. " +
			'Do not claim vision capabilities and do not ask anyone to "use vision capabilities". ' +
			"Continue without the image and tell the user that the image could not be viewed. " +
			"The user can enable this by pinning a vision-capable API profile to a mode (for example a Vision mode)."
		)
	}

	const modeList = imageCapableModes
		.map(({ slug, modelId }) => (modelId ? `\`${slug}\` (runs on ${modelId})` : `\`${slug}\``))
		.join(", ")
	const target = imageCapableModes.length === 1 ? `mode ${modeList}` : `one of these modes: ${modeList}`
	return (
		`${intro} Delegate it with the new_task tool to ${target}. ` +
		"Include the image path and your question, then continue with the textual description it returns. " +
		"Do not delegate the image to any other mode: those cannot see images either."
	)
}

/**
 * Validates if an image can be processed based on size limits and model support.
 * `imageCapableModes` only shapes the notice when the model does not support images.
 */
export async function validateImageForProcessing(
	fullPath: string,
	supportsImages: boolean,
	maxImageFileSize: number,
	maxTotalImageSize: number,
	currentTotalMemoryUsed: number,
	imageCapableModes: ImageCapableMode[] = [],
): Promise<ImageValidationResult> {
	// Check if model supports images
	if (!supportsImages) {
		return {
			isValid: false,
			reason: "unsupported_model",
			notice: buildUnsupportedImageNotice(imageCapableModes),
		}
	}

	const imageStats = await fs.stat(fullPath)
	const imageSizeInMB = imageStats.size / (1024 * 1024)

	// Check individual file size limit
	if (imageStats.size > maxImageFileSize * 1024 * 1024) {
		const imageSizeFormatted = prettyBytes(imageStats.size)
		return {
			isValid: false,
			reason: "size_limit",
			notice: t("tools:readFile.imageTooLarge", {
				size: imageSizeFormatted,
				max: maxImageFileSize,
			}),
			sizeInMB: imageSizeInMB,
		}
	}

	// Check total memory limit
	if (currentTotalMemoryUsed + imageSizeInMB > maxTotalImageSize) {
		const currentMemoryFormatted = prettyBytes(currentTotalMemoryUsed * 1024 * 1024)
		const fileMemoryFormatted = prettyBytes(imageStats.size)
		return {
			isValid: false,
			reason: "memory_limit",
			notice: `Image skipped to avoid size limit (${maxTotalImageSize}MB). Current: ${currentMemoryFormatted} + this file: ${fileMemoryFormatted}. Try fewer or smaller images.`,
			sizeInMB: imageSizeInMB,
		}
	}

	return {
		isValid: true,
		sizeInMB: imageSizeInMB,
	}
}

/**
 * Processes an image file and returns the result
 */
export async function processImageFile(fullPath: string): Promise<ImageProcessingResult> {
	const imageStats = await fs.stat(fullPath)
	const { dataUrls, animatedFrames } = await readImageForModel(fullPath)
	const imageSizeInKB = Math.round(imageStats.size / 1024)
	const imageSizeInMB = imageStats.size / (1024 * 1024)
	let noticeText = t("tools:readFile.imageWithSize", { size: imageSizeInKB })
	if (animatedFrames) {
		noticeText +=
			dataUrls.length === 2
				? `. An animated GIF with ${animatedFrames} frames: the first image attached is its first frame, the second its last frame.`
				: `. An animated GIF with ${animatedFrames} frames: only its first frame is attached, the animation is too large to show its last.`
	}

	return {
		dataUrls,
		sizeInKB: imageSizeInKB,
		sizeInMB: imageSizeInMB,
		notice: noticeText,
	}
}

/**
 * Memory tracker for image processing
 */
export class ImageMemoryTracker {
	private totalMemoryUsed: number = 0

	/**
	 * Gets the current total memory used in MB
	 */
	getTotalMemoryUsed(): number {
		return this.totalMemoryUsed
	}

	/**
	 * Adds to the total memory used
	 */
	addMemoryUsage(sizeInMB: number): void {
		this.totalMemoryUsed += sizeInMB
	}

	/**
	 * Resets the memory tracker
	 */
	reset(): void {
		this.totalMemoryUsed = 0
	}
}
