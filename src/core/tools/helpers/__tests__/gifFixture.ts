import { GifWriter } from "omggif"

/** Palette indices of the test GIFs. */
export const RED = 0
export const GREEN = 1
export const BLUE = 2
const PALETTE = [0xff0000, 0x00ff00, 0x0000ff, 0x000000]

export interface GifFrame {
	x: number
	y: number
	width: number
	height: number
	color: number
	disposal?: number
}

/** A 2x2 GIF whose frames are solid rectangles of one palette colour each. */
export function buildGif(frames: GifFrame[]): Buffer {
	const out = new Uint8Array(1024)
	const writer = new GifWriter(out, 2, 2, { palette: PALETTE, loop: 0 })
	for (const frame of frames) {
		const pixels = new Array<number>(frame.width * frame.height).fill(frame.color)
		writer.addFrame(frame.x, frame.y, frame.width, frame.height, pixels, { disposal: frame.disposal ?? 1 })
	}
	return Buffer.from(out.subarray(0, writer.end()))
}

/** Red background, then green over the bottom-left pixel (disposed as given), then blue over the top-left. */
export function threeFrameGif(greenDisposal = 1): Buffer {
	return buildGif([
		{ x: 0, y: 0, width: 2, height: 2, color: RED },
		{ x: 0, y: 1, width: 1, height: 1, color: GREEN, disposal: greenDisposal },
		{ x: 0, y: 0, width: 1, height: 1, color: BLUE },
	])
}

/** A copy of the GIF whose little-endian width and height at `offset` say 65535 x 65535; no pixel changes. */
function declareHuge(gif: Buffer, offset: number): Buffer {
	const out = Buffer.from(gif)
	out.writeUInt16LE(65535, offset)
	out.writeUInt16LE(65535, offset + 2)
	return out
}

/** threeFrameGif whose picture (the logical screen) claims to be 65535 x 65535. */
export function hugePictureGif(): Buffer {
	return declareHuge(threeFrameGif(), 6)
}

/** threeFrameGif whose green frame claims to be 65535 x 65535: its image descriptor is the one at (0, 1). */
export function hugeSecondFrameGif(): Buffer {
	const gif = threeFrameGif()
	return declareHuge(gif, gif.indexOf(Buffer.from([0x2c, 0, 0, 1, 0])) + 5)
}
