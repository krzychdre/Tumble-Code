// Runs in the fitImage worker only: the extension host must not bundle omggif,
// fast-png or Jimp (scaleImage).
import { encode as encodePng } from "fast-png"
import { GifReader } from "omggif"

import { type FitGifRequest, type FitGifResponse, type FittedImage, fitSingleImage } from "./imageFitRules"
import { scaleImage } from "./scaleImage"

// Decoding runs at about 180 million pixels a second, and a GIF's declared
// sizes, which the allocations follow, do not depend on its file size.
/** Largest GIF picture or first frame decoded: about 100 MB of RGBA. */
const MAX_GIF_PICTURE_PIXELS = 25_000_000
/** Most frame pixels drawn to compose the last frame: bounds a worker's time per GIF to about a second. */
const MAX_GIF_DRAWN_PIXELS = 200_000_000

/**
 * The GIF as the model may get it: a still one (or one omggif cannot parse)
 * fitted like any image, an animated one as its stills, each fitted.
 */
export async function fitGif({ data, header, limits, region }: FitGifRequest): Promise<FitGifResponse> {
	const bytes = Buffer.from(data, "base64")
	const reader = parseGif(bytes)
	if (!reader || reader.numFrames() === 1) {
		const fitted = await fitSingleImage(data, bytes.length, header, limits, region, scaleImage)
		return "refused" in fitted ? fitted : { images: [fitted] }
	}
	if (reader.numFrames() === 0) {
		return { refused: "it is a GIF with no frames" }
	}
	const stills = gifStills(reader)
	if (!stills) {
		return { refused: "it is an animated GIF too large to turn into still images" }
	}
	const fitted = await Promise.all(
		stills.map((png) =>
			fitSingleImage(
				Buffer.from(png).toString("base64"),
				png.length,
				{ ...header, mime: "image/png" },
				limits,
				region,
				scaleImage,
			),
		),
	)
	const refusal = fitted.find((still): still is { refused: string } => "refused" in still)
	if (refusal) {
		return refusal
	}
	return { images: fitted as FittedImage[], animatedFrames: reader.numFrames() }
}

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
	if (frameCount === 0) {
		return undefined
	}
	const frameInfos = Array.from({ length: frameCount }, (_, i) => reader.frameInfo(i))
	const areas = frameInfos.map((frame) => frame.width * frame.height)
	if (Math.max(width * height, areas[0]) > MAX_GIF_PICTURE_PIXELS) {
		return undefined
	}
	const drawn = areas.reduce((sum, area) => sum + area, 0)
	const last = drawn > MAX_GIF_DRAWN_PIXELS ? 0 : frameCount - 1
	// Validate bounds only for frames we actually decode, so a huge later frame that exceeds
	// MAX_GIF_DRAWN_PIXELS still falls back to returning frame 0 instead of refusing the GIF.
	for (let i = 0; i <= last; i++) {
		const frame = frameInfos[i]
		if (
			frame.x < 0 ||
			frame.y < 0 ||
			frame.width < 0 ||
			frame.height < 0 ||
			frame.x + frame.width > width ||
			frame.y + frame.height > height
		) {
			return undefined
		}
	}
	const canvas = new Uint8Array(width * height * 4)
	// Reuse a single scratch buffer sized to the largest disposal=3 dirty rect instead of
	// copying the entire canvas on every frame.
	let maxRestoreBytes = 0
	for (let i = 0; i <= last; i++) {
		if (frameInfos[i].disposal === 3) {
			maxRestoreBytes = Math.max(maxRestoreBytes, areas[i] * 4)
		}
	}
	const restoreBuffer = maxRestoreBytes > 0 ? new Uint8Array(maxRestoreBytes) : undefined
	const frames: Uint8Array[] = []
	for (let i = 0; i <= last; i++) {
		const frame = frameInfos[i]
		const rowBytes = frame.width * 4
		if (frame.disposal === 3 && restoreBuffer && rowBytes > 0) {
			for (let row = 0; row < frame.height; row++) {
				const srcStart = ((frame.y + row) * width + frame.x) * 4
				restoreBuffer.set(canvas.subarray(srcStart, srcStart + rowBytes), row * rowBytes)
			}
		}
		reader.decodeAndBlitFrameRGBA(i, canvas)
		if (i === 0 || i === last) {
			frames.push(encodePng({ width, height, data: canvas, channels: 4 }))
		}
		if (frame.disposal === 2) {
			// Restore to background: viewers clear the frame's area to transparent.
			for (let y = frame.y; y < frame.y + frame.height; y++) {
				canvas.fill(0, (y * width + frame.x) * 4, (y * width + frame.x + frame.width) * 4)
			}
		} else if (frame.disposal === 3 && restoreBuffer && rowBytes > 0) {
			for (let row = 0; row < frame.height; row++) {
				const dstStart = ((frame.y + row) * width + frame.x) * 4
				const srcStart = row * rowBytes
				canvas.set(restoreBuffer.subarray(srcStart, srcStart + rowBytes), dstStart)
			}
		}
	}
	return frames
}
