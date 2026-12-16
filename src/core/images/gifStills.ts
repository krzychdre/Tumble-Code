import { encode as encodePng } from "fast-png"
import { GifReader } from "omggif"

// Decoding runs on the extension host's thread at about 180 million pixels a
// second, and a GIF's declared sizes do not depend on its file size.
/** Largest GIF picture or first frame decoded: about 100 MB of RGBA. */
const MAX_GIF_PICTURE_PIXELS = 25_000_000
/** Most frame pixels drawn to compose the last frame: about a second of decoding. */
const MAX_GIF_DRAWN_PIXELS = 200_000_000

/** The GIF's reader, or undefined for a GIF omggif cannot parse (it rejects some valid ones, e.g. with a plain text extension). */
export function parseGif(bytes: Buffer): GifReader | undefined {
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
export function gifStills(reader: GifReader): Uint8Array[] | undefined {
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
