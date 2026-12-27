import type { FileEntry, ImageRegionParams, LineRange, ReadFileMode } from "@tumble-code/types"

import { DEFAULT_LINE_LIMIT } from "../../prompts/tools/native-tools/read_file"
import type { ImageFileForModel } from "./imageHelpers"

/** One legacy line range as 1-based offset and limit. */
export interface LineSlice {
	offset: number
	limit: number
}

/** Internal entry structure for tracking file read parameters. */
export interface InternalFileEntry {
	path: string
	mode?: ReadFileMode
	offset?: number
	char_offset?: number
	limit?: number
	anchor_line?: number
	max_levels?: number
	include_siblings?: boolean
	include_header?: boolean
	max_lines?: number
	/** For an image: the rectangle to read, in the original image's pixels. */
	image_region?: ImageRegionParams
	/** Legacy `lineRanges`, converted to 1-based offset/limit pairs and read one after another in slice mode. */
	slices?: LineSlice[]
}

/**
 * For a scaled image: how to read a detail at full resolution, as a call to
 * copy. The example region is the top-left part as large as the image sent, so
 * it arrives unscaled.
 */
export function imageRegionHint(relPath: string, image: Exclude<ImageFileForModel, { refused: string }>): string {
	const { source, sent, region } = image
	const shown = region ?? source
	if (sent.width >= shown.width && sent.height >= shown.height) {
		return ""
	}
	const example = JSON.stringify({
		path: relPath,
		image_region: { x: 0, y: 0, width: sent.width, height: sent.height },
	})
	return (
		` Small details may be unreadable at this size. To read part of the image at full resolution, call read_file again on this path with image_region, a rectangle in the pixels of the original ${source.width}x${source.height} image (x and y are its top-left corner).` +
		` A rectangle of up to ${sent.width}x${sent.height} pixels arrives unscaled. Example for the top-left part: ${example}`
	)
}

/** Models under a strict schema fill every parameter, often with 0: a value below 1 means the default. */
export function positiveOrUnset(value: number | undefined): number | undefined {
	return value !== undefined && value >= 1 ? Math.floor(value) : undefined
}

/** Whether a char_offset asks for more than the start of a line; missing, null and 0 do not. */
export function startsInsideLine(charOffset: number | undefined): boolean {
	return (charOffset ?? 1) > 1
}

/** Read the slices of one file one after another; together they hold at most about `maxChars` characters. */
export function readSlicesWithin(
	maxChars: number,
	slices: LineSlice[],
	read: (slice: LineSlice, charsLeft: number) => string,
): string {
	const blocks: string[] = []
	let charsLeft = maxChars
	for (const slice of slices) {
		const block = read(slice, charsLeft)
		blocks.push(block)
		charsLeft -= block.length
	}
	return blocks.join("\n\n")
}

/**
 * Convert one legacy `files` entry to the single-file entry. Line ranges are 1-based and
 * inclusive; each becomes an offset/limit slice.
 */
export function legacyEntryToInternal(entry: FileEntry): InternalFileEntry {
	const slices = (entry.lineRanges ?? []).map((range: LineRange) => {
		const start = Number.isFinite(range.start) ? Math.floor(range.start) : 1
		const end = Number.isFinite(range.end) ? Math.floor(range.end) : start
		const offset = Math.max(1, start)
		// Cap each range at the default line limit, like a new-format read without a limit;
		// the truncation notice then tells the model how to read on.
		const limit = Math.min(DEFAULT_LINE_LIMIT, Math.max(1, end - offset + 1))
		return { offset, limit }
	})
	return slices.length > 0 ? { path: entry.path, slices } : { path: entry.path }
}
