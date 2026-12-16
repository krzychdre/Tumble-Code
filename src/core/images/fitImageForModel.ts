import { imageFileSize, type ImageHeader } from "@tumble-code/core"

import { runFitImageWorker } from "./fitImagePool"
import { gifStills, parseGif } from "./gifStills"
import { type ImageLimits, type ImageRegion, MAX_SOURCE_PIXELS, fitSize, fitsByteLimit } from "./imageFitRules"

/** An image as the model gets it: an image file as base64, with its MIME type and pixel size. */
export interface FittedImage {
	mime: string
	data: string
	width: number
	height: number
}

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
 * An image that fits and needs no other format goes out unchanged; the rest is
 * decoded in the fitImage worker. `refused` says why the image cannot be sent;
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

	const reader = header.mime === "image/gif" ? parseGif(bytes) : undefined
	if (reader && reader.numFrames() > 1) {
		const stills = gifStills(reader)
		if (!stills) {
			return { refused: "it is an animated GIF too large to turn into still images" }
		}
		const fitted = await Promise.all(
			stills.map((png) =>
				fitOne(
					Buffer.from(png).toString("base64"),
					png.length,
					{ ...header, mime: "image/png" },
					limits,
					clamped,
				),
			),
		)
		const refusal = fitted.find((still): still is { refused: string } => "refused" in still)
		if (refusal) {
			return refusal
		}
		return { images: fitted as FittedImage[], source, region: clamped, animatedFrames: reader.numFrames() }
	}

	const fitted = await fitOne(base64, bytes.length, header, limits, clamped)
	return "refused" in fitted ? fitted : { images: [fitted], source, region: clamped }
}

async function fitOne(
	base64: string,
	byteLength: number,
	header: ImageHeader,
	limits: ImageLimits,
	region: ImageRegion | undefined,
): Promise<FittedImage | { refused: string }> {
	const width = region?.width ?? header.width
	const height = region?.height ?? header.height
	const fitted = fitSize(width, height, limits)
	const withinBytes = fitsByteLimit(byteLength, limits)
	const unchanged = { mime: header.mime, data: base64, width, height }
	// Providers take PNG, JPEG, GIF and WebP.
	if (fitted.width === width && fitted.height === height && withinBytes && !region && header.mime !== "image/bmp") {
		return unchanged
	}
	// WebP cannot be decoded here. A size limit is where the provider scales down itself; its byte limit is a refusal.
	if (header.mime === "image/webp") {
		if (region) {
			return { refused: "it is a WebP image, which cannot be cropped to image_region" }
		}
		return withinBytes
			? unchanged
			: {
					refused: `it is a WebP image over the limit of ${limits.maxImageBytes} bytes, and WebP cannot be made smaller`,
				}
	}
	return runFitImageWorker({ data: base64, sourceMime: header.mime, limits, region })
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
