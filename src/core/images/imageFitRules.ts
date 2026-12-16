// Shared by the main thread and the fitImage worker. It must not import Jimp:
// esbuild would bundle Jimp into extension.js.

/** The largest image a model takes. An absent field means no limit of that kind. */
export interface ImageLimits {
	/** Longest side, in pixels. */
	maxImageSide?: number
	/** Area, in pixels. */
	maxImagePixels?: number
	/** Area counted in square patches of `size` pixels, each side rounded up: at most `count` patches. */
	maxImagePatches?: { size: number; count: number }
	/** Size of the image file sent, counted as base64 like providers count it, in bytes. */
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

/** The length of `byteLength` bytes as base64. */
export function base64Length(byteLength: number): number {
	return Math.ceil(byteLength / 3) * 4
}

/** Whether an image file of `byteLength` bytes fits `limits.maxImageBytes`. */
export function fitsByteLimit(byteLength: number, limits: ImageLimits): boolean {
	return !limits.maxImageBytes || base64Length(byteLength) <= limits.maxImageBytes
}

/** `value` rounded to the nearest integer, a half to the even one. */
function roundHalfEven(value: number): number {
	const floor = Math.floor(value)
	const fraction = value - floor
	if (fraction !== 0.5) {
		return Math.round(value)
	}
	return floor % 2 === 0 ? floor : floor + 1
}

/**
 * The largest size with the same aspect ratio within the limits; never larger
 * than the image. Anthropic's reference rule: the longest side that fits, the
 * other side rounded half to even. Patch counts make the area grow in steps, so
 * the longest side is searched for instead of computed.
 */
export function fitSize(width: number, height: number, limits: ImageLimits): { width: number; height: number } {
	const long = Math.max(width, height)
	const short = Math.min(width, height)
	const shortFor = (side: number) => Math.max(1, roundHalfEven((side * short) / long))
	const fits = (side: number) => {
		const other = shortFor(side)
		const patches = limits.maxImagePatches
		return (
			(!limits.maxImageSide || side <= limits.maxImageSide) &&
			(!limits.maxImagePixels || side * other <= limits.maxImagePixels) &&
			(!patches || Math.ceil(side / patches.size) * Math.ceil(other / patches.size) <= patches.count)
		)
	}
	// Binary search for the longest side that fits: fits() only turns false as the side grows.
	let low = 1
	let high = long
	while (low < high) {
		const middle = Math.ceil((low + high) / 2)
		if (fits(middle)) {
			low = middle
		} else {
			high = middle - 1
		}
	}
	const side = low
	const other = shortFor(side)
	return width >= height ? { width: side, height: other } : { width: other, height: side }
}
