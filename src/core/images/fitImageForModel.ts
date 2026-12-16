import { imageFileSize } from "@tumble-code/core"

import { runFitGifWorker, runFitImageWorker } from "./fitImagePool"
import {
	type FittedImage,
	type ImageLimits,
	type ImageRegion,
	MAX_SOURCE_PIXELS,
	fitSingleImage,
} from "./imageFitRules"

export type FitOutcome =
	| {
			/** One image, or the first and last frames of an animated GIF. */
			images: FittedImage[]
			/** The pixel size of the image before fitting. */
			source: { width: number; height: number }
			/** `region` clamped to the image. */
			region?: ImageRegion
			animatedFrames?: number
	  }
	| { refused: string }

/**
 * The image in `base64` as the model may get it: its MIME type from its bytes,
 * an animated GIF as still frames, cropped to `region` and scaled into `limits`.
 * An image that fits and needs no other format goes out unchanged; the rest,
 * and every GIF (telling a still one from an animated one means parsing it),
 * goes to the fitImage worker. `refused` says why the image cannot be sent;
 * a failure of the worker is thrown, because it says nothing about the image.
 */
export async function fitImageForModel(base64: string, limits: ImageLimits, region?: ImageRegion): Promise<FitOutcome> {
	const bytes = Buffer.from(base64, "base64")
	const header = imageFileSize(bytes)
	if (!header) {
		return {
			refused:
				"its bytes are not a PNG, JPEG, GIF, WebP or BMP image (TIFF, AVIF, ICO and SVG cannot be sent, and the file may be damaged)",
		}
	}
	const source = { width: header.width, height: header.height }
	if (header.width * header.height > MAX_SOURCE_PIXELS) {
		return {
			refused: `it is ${header.width}x${header.height} pixels, more than the ${MAX_SOURCE_PIXELS / 1_000_000} megapixels an image may have`,
		}
	}
	let clamped: ImageRegion | undefined
	if (region) {
		clamped = clampRegion(region, header)
		if (!clamped) {
			return {
				refused: `image_region ${JSON.stringify(region)} has no pixels inside the ${header.width}x${header.height} image; x and width must lie within 0 to ${header.width}, y and height within 0 to ${header.height}`,
			}
		}
	}

	if (header.mime === "image/gif") {
		const fitted = await runFitGifWorker({ data: base64, header, limits, region: clamped })
		return "refused" in fitted ? fitted : { ...fitted, source, region: clamped }
	}
	const fitted = await fitSingleImage(base64, bytes.length, header, limits, clamped, runFitImageWorker)
	return "refused" in fitted ? fitted : { images: [fitted], source, region: clamped }
}

/** `region` cut to the image's bounds, with whole pixels; undefined when nothing of it is inside. */
function clampRegion(region: ImageRegion, size: { width: number; height: number }): ImageRegion | undefined {
	const clamp = (value: number, max: number) => Math.min(max, Math.max(0, Math.round(value)))
	const x = clamp(region.x, size.width)
	const y = clamp(region.y, size.height)
	const right = clamp(region.x + region.width, size.width)
	const bottom = clamp(region.y + region.height, size.height)
	return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined
}
