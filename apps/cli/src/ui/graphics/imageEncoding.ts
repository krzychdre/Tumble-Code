import { createRequire } from "module"

import type { ImageProtocol, TerminalGraphics } from "./terminalProbe.js"

type ResvgConstructor = typeof import("@resvg/resvg-js").Resvg
type Image2Sixel = typeof import("sixel").image2sixel

const loadModule = createRequire(import.meta.url)
let resvgConstructor: ResvgConstructor | undefined
let sixelEncoder: Image2Sixel | undefined

/** Load `@resvg/resvg-js` lazily on first image/diagram rasterization (PERF-W6). */
function getResvg(): ResvgConstructor {
	resvgConstructor ??= (loadModule("@resvg/resvg-js") as typeof import("@resvg/resvg-js")).Resvg
	return resvgConstructor
}

/** Load `sixel` lazily on first sixel image encoding (PERF-W6). */
function getImage2Sixel(): Image2Sixel {
	sixelEncoder ??= (loadModule("sixel") as typeof import("sixel")).image2sixel
	return sixelEncoder
}

/**
 * From an image (an SVG document or the bytes of a PNG, JPEG, GIF or WebP
 * file) to the escape sequence that draws it (plan: 2026-10-12 cli inline
 * images).
 *
 * resvg does all the decoding and scaling: an SVG renders directly, and a
 * bitmap is wrapped in a one-element SVG. One renderer therefore covers the
 * diagrams and the image files, and the result is always pixels at exactly
 * the size the transcript reserved for it.
 */

export interface PixelSize {
	width: number
	height: number
}

/** Where an image goes: the most it may take, in character cells. */
export interface ImageBox {
	maxColumns: number
	maxRows: number
}

export interface ImagePlacement extends PixelSize {
	/** Rows of the transcript the image covers. */
	rows: number
}

/**
 * The pixel size to draw an image of `natural` size at: its own size when it
 * fits, otherwise scaled down (never up) to fit the box. Rows round up, since
 * a partly covered row is taken all the same.
 */
export function placeImage(natural: PixelSize, box: ImageBox, graphics: TerminalGraphics): ImagePlacement | undefined {
	if (natural.width <= 0 || natural.height <= 0 || box.maxColumns <= 0 || box.maxRows <= 0) {
		return undefined
	}
	// A sixel terminal cuts off what exceeds its largest image instead of scaling.
	const limit = graphics.protocol === "sixel" ? graphics.maxImage : undefined
	const scale = Math.min(
		1,
		(box.maxColumns * graphics.cellWidth) / natural.width,
		(box.maxRows * graphics.cellHeight) / natural.height,
		limit ? limit.width / natural.width : 1,
		limit ? limit.height / natural.height : 1,
	)
	const width = Math.max(1, Math.floor(natural.width * scale))
	const height = Math.max(1, Math.floor(natural.height * scale))
	return { width, height, rows: Math.ceil(height / graphics.cellHeight) }
}

/**
 * The most pixels an image file may have to be drawn: 4096 x 4096, so a 12
 * megapixel phone photo fits. resvg decodes a bitmap at its full size before
 * scaling it down, synchronously, 4 bytes a pixel and more: a 380 KB PNG with
 * a 10000 x 10000 header took 470 MB and a second to draw at 600 x 600. The
 * path comes from the model's answer, so the header is not to be trusted.
 */
export const MAX_IMAGE_PIXELS = 4096 * 4096

/** An SVG document that draws the image file `bytes` at `size`. */
export function wrapBitmapInSvg(bytes: Uint8Array, mime: string, size: PixelSize): string {
	const data = Buffer.from(bytes).toString("base64")
	return (
		`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
		`width="${size.width}" height="${size.height}">` +
		`<image width="${size.width}" height="${size.height}" preserveAspectRatio="none" ` +
		`xlink:href="data:${mime};base64,${data}"/></svg>`
	)
}

export interface Raster extends PixelSize {
	/** RGBA, 4 bytes per pixel, row by row. */
	pixels: Uint8Array
	png: Uint8Array
}

/** Render `svg` at `width` pixels (the height follows the aspect ratio). */
export function rasterizeSvg(svg: string, width: number): Raster {
	const Resvg = getResvg()
	const rendered = new Resvg(svg, {
		fitTo: { mode: "width", value: width },
		font: { loadSystemFonts: true, defaultFontFamily: "DejaVu Sans" },
	}).render()
	return {
		width: rendered.width,
		height: rendered.height,
		pixels: new Uint8Array(rendered.pixels),
		png: new Uint8Array(rendered.asPng()),
	}
}

/** kitty takes at most 4096 bytes of payload per escape sequence. */
const KITTY_CHUNK = 4096

/** Sixel's background when the terminal did not report its own. */
const DEFAULT_BACKGROUND = "#000000"

/**
 * `pixels` blended onto the opaque colour `background` (`#rrggbb`). Sixel has
 * no partial transparency, and the palette reduction treats a half
 * transparent pixel by its colour alone: the smoothed edges of light text on
 * a transparent background came out dark, and small text turned unreadable.
 */
export function flattenOnto(pixels: Uint8Array, background: string): Uint8Array {
	const bg = [1, 3, 5].map((start) => parseInt(background.slice(start, start + 2), 16))
	const out = new Uint8Array(pixels.length)
	for (let i = 0; i < pixels.length; i += 4) {
		const alpha = pixels[i + 3]! / 255
		for (let c = 0; c < 3; c++) {
			out[i + c] = Math.round(pixels[i + c]! * alpha + bg[c]! * (1 - alpha))
		}
		out[i + 3] = 255
	}
	return out
}

interface EncodeOptions {
	/**
	 * Let the terminal move the cursor past the image. Without it the caller
	 * puts the cursor back itself (see `inlineImages.ts`), and kitty is told
	 * to leave it alone.
	 */
	movesCursor?: boolean
	/** The terminal background, for the protocols without transparency. */
	background?: string
	/** Sixel colour registers; an image with more colours than registers comes out in wrong colours. */
	colors?: number
}

/** The escape sequence that draws `raster` at the cursor, in its own pixel size. */
export function encodeImage(
	protocol: ImageProtocol,
	raster: Raster,
	{ movesCursor = false, background = DEFAULT_BACKGROUND, colors = 256 }: EncodeOptions = {},
): string {
	switch (protocol) {
		case "kitty": {
			// a=T: transmit and display; f=100: PNG; q=2: no replies, which
			// would otherwise arrive on stdin as typed input; C=1: leave the
			// cursor where it is.
			const data = Buffer.from(raster.png).toString("base64")
			const display = `a=T,f=100,t=d,q=2${movesCursor ? "" : ",C=1"}`
			const parts: string[] = []
			for (let start = 0; start < data.length; start += KITTY_CHUNK) {
				const more = start + KITTY_CHUNK < data.length ? 1 : 0
				const keys = start === 0 ? `${display},m=${more}` : `m=${more}`
				parts.push(`\x1b_G${keys};${data.slice(start, start + KITTY_CHUNK)}\x1b\\`)
			}
			return parts.join("")
		}
		case "iterm": {
			const data = Buffer.from(raster.png).toString("base64")
			const args = `inline=1;size=${raster.png.length};width=${raster.width}px;height=${raster.height}px;preserveAspectRatio=1`
			return `\x1b]1337;File=${args}:${data}\x07`
		}
		case "sixel":
			return getImage2Sixel()(
				flattenOnto(raster.pixels, background),
				raster.width,
				raster.height,
				Math.max(2, Math.min(256, colors)),
			)
	}
}
