// Shared by the main thread and the fitImage worker. It must not import Jimp:
// esbuild would bundle Jimp into extension.js.

/** The largest image a model takes. An absent field means no limit of that kind. */
export interface ImageLimits {
	/** Longest side, in pixels. */
	maxImageSide?: number
	/** Area, in pixels. */
	maxImagePixels?: number
	/** Size of the image file sent, in bytes. */
	maxImageBytes?: number
}

/** A rectangle of an image, in its pixels. */
export interface ImageRegion {
	x: number
	y: number
	width: number
	height: number
}

/** A larger header is refused before decoding: about 200 MB of RGBA. */
export const MAX_SOURCE_PIXELS = 50_000_000

export const JPEG_QUALITY = 85

/** What the fitImage worker gets: an image to crop to `region`, then scale and encode within `limits`. */
export interface FitImageRequest {
	data: string
	sourceMime: string
	limits: ImageLimits
	region?: ImageRegion
}

/** The worker's answer: the image file as base64. */
export interface FitImageResponse {
	mime: string
	data: string
	width: number
	height: number
}

/** The smallest limit of each kind among `sources`. */
export function combineImageLimits(...sources: ImageLimits[]): ImageLimits {
	const smallest = (key: keyof ImageLimits) => {
		const values = sources.flatMap((source) => (source[key] === undefined ? [] : [source[key]]))
		return values.length > 0 ? Math.min(...values) : undefined
	}
	return {
		maxImageSide: smallest("maxImageSide"),
		maxImagePixels: smallest("maxImagePixels"),
		maxImageBytes: smallest("maxImageBytes"),
	}
}

/** The largest size with the same aspect ratio within the side and area limits; never larger than the image. */
export function fitSize(width: number, height: number, limits: ImageLimits): { width: number; height: number } {
	const scale = Math.min(
		1,
		limits.maxImageSide ? limits.maxImageSide / Math.max(width, height) : 1,
		limits.maxImagePixels ? Math.sqrt(limits.maxImagePixels / (width * height)) : 1,
	)
	if (scale === 1) {
		return { width, height }
	}
	return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
}
