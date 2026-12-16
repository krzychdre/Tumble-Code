import * as fs from "fs/promises"
import prettyBytes from "pretty-bytes"

import { t } from "../../../i18n"
import { type FitOutcome, fitImageForModel } from "../../images/fitImageForModel"
import type { ImageLimits, ImageRegion } from "../../images/imageFitRules"

/** A larger image file is not read: about 50 megapixels of compressed photo. */
const MAX_IMAGE_SOURCE_MB = 50

/**
 * Extensions read as images. Formats providers do not take (SVG, ICO, TIFF,
 * AVIF) are read too, so the model is told why the image did not come.
 */
const SUPPORTED_IMAGE_FORMATS = [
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

/** An image file as the model gets it (fitImageForModel), or why it does not. */
export type ImageFileForModel =
	| {
			/** One image, or the first and last frames of an animated GIF. */
			dataUrls: string[]
			/** Bytes of the images sent. */
			sentBytes: number
			fileBytes: number
			/** The pixel size of the file's image, and of the image sent. */
			source: { width: number; height: number }
			sent: { width: number; height: number }
			region?: ImageRegion
			animatedFrames?: number
	  }
	| { refused: string }

/**
 * Reads an image file and fits it to `limits` (fitImageForModel): its format
 * comes from its bytes, not its name, an animated GIF becomes still frames, a
 * large image is scaled down.
 */
export async function readImageForModel(
	filePath: string,
	limits: ImageLimits,
	region?: ImageRegion,
): Promise<ImageFileForModel> {
	const { size: fileBytes } = await fs.stat(filePath)
	if (fileBytes > MAX_IMAGE_SOURCE_MB * 1024 * 1024) {
		return {
			refused: t("tools:readFile.imageTooLarge", { size: prettyBytes(fileBytes), max: MAX_IMAGE_SOURCE_MB }),
		}
	}
	const data = (await fs.readFile(filePath)).toString("base64")
	let outcome: FitOutcome
	try {
		outcome = await fitImageForModel(data, limits, region)
	} catch (error) {
		return { refused: `scaling it failed: ${error instanceof Error ? error.message : String(error)}` }
	}
	if ("refused" in outcome) {
		return outcome
	}
	const { images, source, animatedFrames } = outcome
	return {
		dataUrls: images.map(({ mime, data }) => `data:${mime};base64,${data}`),
		sentBytes: images.reduce((sum, { data }) => sum + Buffer.byteLength(data, "base64"), 0),
		fileBytes,
		source,
		sent: { width: images[0]!.width, height: images[0]!.height },
		region: outcome.region,
		animatedFrames,
	}
}

/** What the model is told about an image it got: the file's size and pixels, what was cropped and scaled, the frames of an animated GIF. */
export function imageNotice(image: Exclude<ImageFileForModel, { refused: string }>): string {
	const { region, sent, animatedFrames } = image
	const sentences = [
		t("tools:readFile.imageWithSize", {
			size: prettyBytes(image.fileBytes),
			width: image.source.width,
			height: image.source.height,
		}),
	]
	if (region) {
		sentences.push(
			`Only its region x=${region.x}, y=${region.y}, width=${region.width}, height=${region.height} was sent`,
		)
	}
	const shown = region ?? image.source
	if (sent.width !== shown.width || sent.height !== shown.height) {
		sentences.push(
			`Scaled from ${shown.width}x${shown.height} to ${sent.width}x${sent.height} to fit the model's image limits`,
		)
	}
	if (animatedFrames) {
		sentences.push(
			image.dataUrls.length === 2
				? `An animated GIF with ${animatedFrames} frames: the first image attached is its first frame, the second its last frame`
				: `An animated GIF with ${animatedFrames} frames: only its first frame is attached, the animation is too large to show its last`,
		)
	}
	return `${sentences.join(". ")}.`
}

/** Checks if a file extension is read as an image */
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
export function unsupportedImageNotice(imageCapableModes: ImageCapableMode[]): string {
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
