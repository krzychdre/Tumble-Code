/**
 * ReadFileTool - Codex-inspired file reading with indentation mode support.
 *
 * Supports two modes:
 * 1. Slice mode (default): Read contiguous lines with offset/limit
 * 2. Indentation mode: Extract semantic code blocks based on indentation hierarchy
 *
 * Also supports legacy format for backward compatibility:
 * - Legacy format: { files: [{ path: string, lineRanges?: [...] }] }
 */
import path from "path"
import * as fs from "fs/promises"
import { isBinaryFile } from "isbinaryfile"
import prettyBytes from "pretty-bytes"

import type {
	ReadFileParams,
	ReadFileMode,
	ReadFileToolParams,
	FileEntry,
	ImageRegionParams,
	LineRange,
} from "@tumble-code/types"
import {
	SETTINGS_DEFAULTS,
	TOOL_GROUPS,
	isCompactProfile,
	isLegacyReadFileParams,
	type ClineSayTool,
} from "@tumble-code/types"

import { Task } from "../task/Task"
import { ignorePartialAskRejection } from "../task/AskIgnoredError"
import { compactResponses, formatResponse } from "../prompts/responses"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import { getReadablePath } from "../../utils/path"
import { extractTextFromFile, getSupportedBinaryFormats } from "../../integrations/misc/extract-text"
import { readWithIndentation, readWithSlice } from "../../integrations/misc/indentation-reader"
import { charOffsetPastEndNote, type ReadRequest } from "../../integrations/misc/read-window"
import { DEFAULT_LINE_LIMIT, READ_MAX_CHARS } from "../prompts/tools/native-tools/read_file"
import type { ToolUse, PushToolResult } from "../../shared/tools"

import {
	imageNotice,
	isSupportedImageFormat,
	type ImageFileForModel,
	readImageForModel,
	unsupportedImageNotice,
	ImageMemoryTracker,
	type ImageCapableMode,
} from "./helpers/imageHelpers"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import { imageLimitsForModel, modelSeesImages } from "../images/imageLimits"
import type { ImageLimits } from "../images/imageFitRules"
import { describeReadFile } from "./toolDescriptors"
import { COMPACT_READ_MAX_CHARS, compactReadLimit, compactReadOffset, formatCompactRead } from "./helpers/compactRead"
import { mainDirectoryHint } from "./helpers/mainDirectoryHint"
import { hasLineNumberPrefixes, stripLineNumberPrefixes } from "./helpers/compactEdit"

const EDIT_TOOLS = new Set<string | undefined>([...TOOL_GROUPS.edit.tools, ...(TOOL_GROUPS.edit.customTools ?? [])])

// ─── Types ────────────────────────────────────────────────────────────────────

/** One legacy line range as 1-based offset and limit. */
interface LineSlice {
	offset: number
	limit: number
}

/**
 * Internal entry structure for tracking file read parameters.
 */
interface InternalFileEntry {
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

/** What reading images in one read_file call keeps to. */
interface ImageSettings {
	limits: ImageLimits
	/** MB of all images one call sends. */
	maxTotalImageSize: number
}

interface FileResult {
	path: string
	status: "approved" | "denied" | "blocked" | "error" | "pending"
	content?: string
	error?: string
	notice?: string
	nativeContent?: string
	imageDataUrls?: string[]
	feedbackText?: string
	feedbackImages?: string[]
	// Store the original entry for mode processing
	entry?: InternalFileEntry
	/** Characters of text left for this file: all files of one call share one cap. */
	maxChars: number
}

/**
 * For a scaled image: how to read a detail at full resolution, as a call to
 * copy. The example region is the top-left part as large as the image sent, so
 * it arrives unscaled.
 */
function imageRegionHint(relPath: string, image: Exclude<ImageFileForModel, { refused: string }>): string {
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
function positiveOrUnset(value: number | undefined): number | undefined {
	return value !== undefined && value >= 1 ? Math.floor(value) : undefined
}

// ─── Tool Implementation ──────────────────────────────────────────────────────

export class ReadFileTool extends BaseTool<"read_file"> {
	readonly name = "read_file" as const

	async execute(params: ReadFileToolParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		// Dispatch to legacy or new execution path based on format
		if (isLegacyReadFileParams(params)) {
			return this.executeLegacy(params.files, task, callbacks)
		}

		return this.executeNew(params, task, callbacks)
	}

	/**
	 * Execute new single-file format with slice/indentation mode support.
	 */
	private async executeNew(params: ReadFileParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult, toolCallId } = callbacks
		const filePath = params.path

		if (isCompactProfile(task.apiConfiguration)) {
			return this.executeCompact(params, task, callbacks)
		}

		// Validate input
		if (!filePath) {
			this.recordFailure(task, "read_file")
			const errorMsg = await task.sayAndCreateMissingParamError("read_file", "path")
			pushToolResult(`Error: ${errorMsg}`)
			return
		}

		// A char_offset continues a slice: a model that copies `mode` along must not get the same block again.
		const mode = startsInsideLine(params.char_offset) ? "slice" : params.mode

		// Only indentation mode uses the anchor, and there it is the point of the call.
		const anchorLine = params.indentation?.anchor_line
		if (mode === "indentation" && anchorLine !== undefined && anchorLine < 1) {
			pushToolResult(
				`Error: anchor_line must be 1 or higher (got ${anchorLine}). Set it to the number of a line inside the block you want. To read the file from the start instead, call read_file with ${JSON.stringify({ path: filePath })}.`,
			)
			return
		}

		const fileEntry: InternalFileEntry = {
			path: filePath,
			mode,
			offset: positiveOrUnset(params.offset),
			char_offset: positiveOrUnset(params.char_offset),
			limit: positiveOrUnset(params.limit),
			anchor_line: anchorLine,
			max_levels: params.indentation?.max_levels,
			include_siblings: params.indentation?.include_siblings,
			include_header: params.indentation?.include_header,
			max_lines: positiveOrUnset(params.indentation?.max_lines),
			image_region: params.image_region,
		}

		await this.readEntries(task, [fileEntry], pushToolResult, toolCallId)
	}

	/**
	 * The single-file format under the compact profile: a plain slice of at most
	 * `COMPACT_READ_MAX_LINES` lines from `offset` (below 1 reads from line 1);
	 * `mode` and `indentation` are ignored. The output format is set in
	 * `readApprovedFile` (see `formatCompactRead`).
	 */
	private async executeCompact(params: ReadFileParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult, toolCallId } = callbacks

		if (!params.path) {
			this.recordFailure(task, "read_file")
			// Called for its chat row and telemetry; the model gets the short compact text.
			await task.sayAndCreateMissingParamError("read_file", "path")
			pushToolResult(compactResponses.missingParameter("read_file", "path"))
			return
		}

		const fileEntry: InternalFileEntry = {
			path: params.path,
			offset: compactReadOffset(params.offset),
			char_offset: positiveOrUnset(params.char_offset),
			limit: compactReadLimit(params.limit),
		}

		await this.readEntries(task, [fileEntry], pushToolResult, toolCallId)
	}

	/**
	 * Read each entry in turn (rooignore check, approval, read) and push one combined result.
	 * Both input formats end here, so images, size limits and the cumulative image memory
	 * limit behave the same for both.
	 */
	private async readEntries(
		task: Task,
		entries: InternalFileEntry[],
		pushToolResult: PushToolResult,
		toolCallId?: string,
	): Promise<void> {
		const supportsImages = modelSeesImages(task.api.getModel().info, task.apiConfiguration)
		const fileResults: FileResult[] = []
		const imageMemoryTracker = new ImageMemoryTracker()
		let imageSettings: ImageSettings | undefined
		let charsLeft = isCompactProfile(task.apiConfiguration) ? COMPACT_READ_MAX_CHARS : READ_MAX_CHARS

		try {
			for (const entry of entries) {
				const fileResult: FileResult = { path: entry.path, status: "pending", entry, maxChars: charsLeft }
				fileResults.push(fileResult)
				// Update this entry in place, so two entries for the same path never overwrite each other.
				const updateFileResult = (_path: string, updates: Partial<FileResult>) => {
					Object.assign(fileResult, updates)
				}
				const relPath = entry.path

				// RooIgnore validation
				const accessAllowed = task.rooIgnoreController?.validateAccess(relPath)
				if (!accessAllowed) {
					await task.say("rooignore_error", relPath)
					const errorMsg = formatResponse.rooIgnoreError(relPath)
					updateFileResult(relPath, {
						status: "blocked",
						error: errorMsg,
						nativeContent: `File: ${relPath}\nError: ${errorMsg}`,
					})
					continue
				}

				// Request user approval
				await this.requestApproval(task, fileResult, toolCallId)
				if (fileResult.status !== "approved") continue

				if (!imageSettings) {
					const state = await task.providerRef.deref()?.getState()
					imageSettings = {
						limits: imageLimitsForModel(
							task.api.getModel().info,
							task.apiConfiguration,
							state?.maxImageFileSize ?? SETTINGS_DEFAULTS.maxImageFileSize,
						),
						maxTotalImageSize: state?.maxTotalImageSize ?? SETTINGS_DEFAULTS.maxTotalImageSize,
					}
				}

				await this.readApprovedFile(
					task,
					fileResult,
					supportsImages,
					imageSettings,
					imageMemoryTracker,
					updateFileResult,
				)
				charsLeft = Math.max(0, charsLeft - (fileResult.nativeContent?.length ?? 0))
			}

			const hasErrors = fileResults.some((r) => r.status === "error" || r.status === "blocked")
			if (hasErrors) {
				task.didToolFailInCurrentTurn = true
			} else if (
				fileResults.every((r) => r.status === "approved") &&
				// The error of a failed edit says to read the file again: a reset here would hide
				// the loop "edit fails, read, edit fails, read" from the mistake limit.
				!EDIT_TOOLS.has(task.lastToolErrorName)
			) {
				task.consecutiveMistakeCount = 0
			}

			this.buildAndPushResult(task, fileResults, pushToolResult)
		} catch (error) {
			const current = fileResults.at(-1)
			const relPath = current?.path || "unknown"
			const errorMsg = error instanceof Error ? error.message : String(error)

			if (current) {
				Object.assign(current, {
					status: "error",
					error: `Error reading file: ${errorMsg}`,
					nativeContent: `File: ${relPath}\nError: ${errorMsg}`,
				})
			}

			await task.say("error", `Error reading file ${relPath}: ${errorMsg}`)
			task.didToolFailInCurrentTurn = true

			const errorResult = fileResults
				.filter((r) => r.nativeContent)
				.map((r) => r.nativeContent)
				.join("\n\n---\n\n")

			pushToolResult(errorResult || `Error: ${errorMsg}`)
		}
	}

	/**
	 * Read one approved file into its result: directory check, binary formats, then text.
	 */
	private async readApprovedFile(
		task: Task,
		fileResult: FileResult,
		supportsImages: boolean,
		imageSettings: ImageSettings,
		imageMemoryTracker: ImageMemoryTracker,
		updateFileResult: (path: string, updates: Partial<FileResult>) => void,
	): Promise<void> {
		const relPath = fileResult.path
		const fullPath = path.resolve(task.cwd, relPath)
		const entry = fileResult.entry!

		try {
			// Check if path is a directory
			const stats = await fs.stat(fullPath)
			if (stats.isDirectory()) {
				const errorMsg = `Cannot read '${relPath}' because it is a directory. Use list_files tool instead.`
				updateFileResult(relPath, {
					status: "error",
					error: errorMsg,
					nativeContent: `File: ${relPath}\nError: ${errorMsg}`,
				})
				await task.say("error", `Error reading file ${relPath}: ${errorMsg}`)
				return
			}

			// Check for binary file
			const isBinary = await isBinaryFile(fullPath)

			if (isBinary) {
				await this.handleBinaryFile(
					task,
					relPath,
					fullPath,
					supportsImages,
					imageSettings,
					imageMemoryTracker,
					updateFileResult,
					entry,
					fileResult.maxChars,
				)
				return
			}

			// Read text file content with lossy UTF-8 conversion
			// Reading as Buffer first allows graceful handling of non-UTF8 bytes
			// (they become U+FFFD replacement characters instead of throwing)
			const buffer = await fs.readFile(fullPath)
			const fileContent = buffer.toString("utf-8")
			const nativeContent = isCompactProfile(task.apiConfiguration)
				? this.processCompactTextFile(relPath, fileContent, entry, fileResult.maxChars)
				: `File: ${relPath}\n${this.processTextFile(fileContent, entry, fileResult.maxChars)}`

			await task.fileContextTracker.trackFileContext(relPath, "read_tool" as RecordSource)

			updateFileResult(relPath, {
				nativeContent,
			})
		} catch (error) {
			const errorMsg =
				(error instanceof Error ? error.message : String(error)) + (await mainDirectoryHint(task, relPath))
			updateFileResult(relPath, {
				status: "error",
				error: `Error reading file: ${errorMsg}`,
				nativeContent: `File: ${relPath}\nError: ${errorMsg}`,
			})
			await task.say("error", `Error reading file ${relPath}: ${errorMsg}`)
		}
	}

	/**
	 * A text file in the compact format, header included: raw lines, at most
	 * `COMPACT_READ_MAX_LINES` lines per slice and `maxChars` characters in all.
	 * Legacy line ranges become one block per range.
	 */
	private processCompactTextFile(
		relPath: string,
		content: string,
		entry: InternalFileEntry,
		maxChars: number,
	): string {
		if (entry.slices && entry.slices.length > 0) {
			return readSlicesWithin(maxChars, entry.slices, ({ offset, limit }, charsLeft) =>
				formatCompactRead(content, { path: relPath, offset, limit: compactReadLimit(limit) }, charsLeft),
			)
		}
		const request = {
			path: relPath,
			offset: compactReadOffset(entry.offset),
			charOffset: entry.char_offset,
			limit: compactReadLimit(entry.limit),
		}
		return formatCompactRead(content, request, maxChars)
	}

	/**
	 * Process a text file according to the requested mode, up to `maxChars` characters of text.
	 */
	private processTextFile(content: string, entry: InternalFileEntry, maxChars: number): string {
		const mode = entry.mode || "slice"

		if (mode === "indentation") {
			// Indentation mode: semantic block extraction
			// When anchor_line is not provided, default to offset (which defaults to 1)
			const anchorLine = entry.anchor_line ?? entry.offset ?? 1
			const result = readWithIndentation(content, {
				path: entry.path,
				maxChars,
				anchorLine,
				maxLevels: entry.max_levels,
				includeSiblings: entry.include_siblings,
				includeHeader: entry.include_header,
				limit: entry.limit ?? DEFAULT_LINE_LIMIT,
				maxLines: entry.max_lines,
			})

			if (result.notice) {
				return `${result.notice}\n\n${result.content}`
			}
			if (result.includedRanges.length === 0) {
				return result.content
			}
			const rangeStr = result.includedRanges.map(([s, e]) => `${s}-${e}`).join(", ")
			return `${result.content}\n\nIncluded ranges: ${rangeStr} (total: ${result.totalLines} lines)`
		}

		if (entry.slices && entry.slices.length > 0) {
			return readSlicesWithin(maxChars, entry.slices, (slice, charsLeft) =>
				this.readSlice(content, { path: entry.path, ...slice }, charsLeft),
			)
		}

		const request = {
			path: entry.path,
			offset: entry.offset ?? 1,
			charOffset: entry.char_offset,
			limit: entry.limit ?? DEFAULT_LINE_LIMIT,
		}
		return this.readSlice(content, request, maxChars)
	}

	/**
	 * Slice mode (default): simple offset/limit reading.
	 */
	private readSlice(content: string, request: ReadRequest, maxChars: number): string {
		// Splitting an empty file gives one empty line.
		if (content.length === 0) {
			return "Note: File is empty"
		}

		const lines = content.split("\n")
		if (request.offset > lines.length) {
			// The model needs to know the offset was past the end, or it takes a long file for an empty one.
			return `Note: offset ${request.offset} is past the end of the file, which has ${lines.length} lines. Use an offset from 1 to ${lines.length}.`
		}

		const pastEnd = charOffsetPastEndNote(lines, request)
		if (pastEnd) {
			return pastEnd
		}

		const result = readWithSlice(content, request, maxChars)
		// The notice goes on top, to match the @ mention format.
		return result.notice ? `${result.notice}\n\n${result.content}` : result.content
	}

	/**
	 * The modes other than the task's own that run on an image-capable model,
	 * named in the notice for an image this model cannot see. Any failure
	 * counts as "none", which tells the model not to delegate the image.
	 */
	private async findOtherImageCapableModes(task: Task): Promise<ImageCapableMode[]> {
		try {
			const modes = (await task.providerRef.deref()?.findImageCapableModes()) ?? []
			return modes.filter(({ slug }) => slug !== task.taskMode)
		} catch {
			return []
		}
	}

	/**
	 * Handle binary file processing (images, PDF, DOCX, etc.). The text of a document is sliced
	 * by the entry like a text file, up to `maxChars` characters.
	 */
	private async handleBinaryFile(
		task: Task,
		relPath: string,
		fullPath: string,
		supportsImages: boolean,
		imageSettings: ImageSettings,
		imageMemoryTracker: ImageMemoryTracker,
		updateFileResult: (path: string, updates: Partial<FileResult>) => void,
		entry: InternalFileEntry,
		maxChars: number,
	): Promise<void> {
		const fileExtension = path.extname(relPath).toLowerCase()
		const supportedBinaryFormats = getSupportedBinaryFormats()

		// Handle image files
		if (isSupportedImageFormat(fileExtension)) {
			try {
				await task.fileContextTracker.trackFileContext(relPath, "read_tool" as RecordSource)
				const note = (text: string) =>
					updateFileResult(relPath, { nativeContent: `File: ${relPath}\nNote: ${text}` })
				if (!supportsImages) {
					note(unsupportedImageNotice(await this.findOtherImageCapableModes(task)))
					return
				}

				const image = await readImageForModel(fullPath, imageSettings.limits, entry.image_region)
				if ("refused" in image) {
					note(`The image was not sent to the model: ${image.refused}.`)
					return
				}

				const usedMb = imageMemoryTracker.getTotalMemoryUsed()
				const sentMb = image.sentBytes / (1024 * 1024)
				if (usedMb + sentMb > imageSettings.maxTotalImageSize) {
					note(
						`Image skipped to avoid size limit (${imageSettings.maxTotalImageSize}MB). Current: ${prettyBytes(usedMb * 1024 * 1024)} + this file: ${prettyBytes(image.sentBytes)}. Try fewer or smaller images.`,
					)
					return
				}
				imageMemoryTracker.addMemoryUsage(sentMb)

				// The compact toolset has no image_region.
				const hint = isCompactProfile(task.apiConfiguration) ? "" : imageRegionHint(relPath, image)
				updateFileResult(relPath, {
					nativeContent: `File: ${relPath}\nNote: ${imageNotice(image)}${hint}`,
					imageDataUrls: image.dataUrls,
				})
				return
			} catch (error) {
				const errorMsg = error instanceof Error ? error.message : String(error)
				updateFileResult(relPath, {
					status: "error",
					error: `Error reading image file: ${errorMsg}`,
					nativeContent: `File: ${relPath}\nError: ${errorMsg}`,
				})
				await task.say("error", `Error reading image file ${relPath}: ${errorMsg}`)
				return
			}
		}

		// Handle other supported binary formats (PDF, DOCX, etc.)
		if (supportedBinaryFormats && supportedBinaryFormats.includes(fileExtension)) {
			try {
				const content = await extractTextFromFile(fullPath)

				// The extractors number their lines; the readers slice raw text and number what they show.
				const raw = hasLineNumberPrefixes(content) ? stripLineNumberPrefixes(content) : content
				await task.fileContextTracker.trackFileContext(relPath, "read_tool" as RecordSource)
				updateFileResult(relPath, {
					nativeContent: isCompactProfile(task.apiConfiguration)
						? this.processCompactTextFile(relPath, raw, entry, maxChars)
						: `File: ${relPath}\n${this.processTextFile(raw, entry, maxChars)}`,
				})
				return
			} catch (error) {
				const errorMsg = error instanceof Error ? error.message : String(error)
				updateFileResult(relPath, {
					status: "error",
					error: `Error extracting text: ${errorMsg}`,
					nativeContent: `File: ${relPath}\nError: ${errorMsg}`,
				})
				await task.say("error", `Error extracting text from ${relPath}: ${errorMsg}`)
				return
			}
		}

		// Unsupported binary format
		const fileFormat = fileExtension.slice(1) || "bin"
		updateFileResult(relPath, {
			notice: `Binary file format: ${fileFormat}`,
			nativeContent: `File: ${relPath}\nBinary file (${fileFormat}) - content not displayed`,
		})
	}

	/**
	 * Ask the user to approve reading one file; the answer and any feedback land on `fileResult`.
	 */
	private async requestApproval(task: Task, fileResult: FileResult, toolCallId?: string): Promise<void> {
		const relPath = fileResult.path
		const fullPath = path.resolve(task.cwd, relPath)
		const isOutsideWorkspace = isPathOutsideWorkspace(fullPath)
		const lineSnippet = this.getLineSnippet(fileResult.entry!)

		const startLine = this.getStartLine(fileResult.entry!)

		const completeMessage = JSON.stringify({
			tool: "readFile",
			path: getReadablePath(task.cwd, relPath),
			isOutsideWorkspace,
			content: fullPath,
			reason: lineSnippet,
			startLine,
			toolCallId,
		} satisfies ClineSayTool)

		const { response, text, images } = await task.ask("tool", completeMessage, false)

		if (text) await task.say("user_feedback", text, images)
		if (response !== "yesButtonClicked") {
			task.didRejectTool = true
			Object.assign(fileResult, {
				status: "denied",
				nativeContent: `File: ${relPath}\nStatus: Denied by user`,
				feedbackText: text,
				feedbackImages: images,
			})
		} else {
			Object.assign(fileResult, { status: "approved", feedbackText: text, feedbackImages: images })
		}
	}

	/**
	 * Get the starting line number for navigation purposes.
	 */
	private getStartLine(entry: InternalFileEntry): number | undefined {
		if (entry.slices && entry.slices.length > 0) {
			const offset = entry.slices[0].offset
			return offset > 1 ? offset : undefined
		}
		if (entry.mode === "indentation") {
			// For indentation mode, always return the effective anchor line
			return entry.anchor_line ?? entry.offset ?? 1
		}
		const offset = entry.offset ?? 1
		return offset > 1 ? offset : undefined
	}

	/**
	 * Generate a human-readable line snippet for approval messages.
	 */
	private getLineSnippet(entry: InternalFileEntry): string {
		if (entry.slices && entry.slices.length > 0) {
			return entry.slices.map((slice) => `(lines ${slice.offset}-${slice.offset + slice.limit - 1})`).join(", ")
		}

		if (entry.mode === "indentation") {
			// Always show indentation mode with the effective anchor line
			const effectiveAnchor = entry.anchor_line ?? entry.offset ?? 1
			return `(indentation mode at line ${effectiveAnchor})`
		}

		if (startsInsideLine(entry.char_offset)) {
			return `(from line ${entry.offset ?? 1}, character ${entry.char_offset})`
		}

		const limit = entry.limit ?? DEFAULT_LINE_LIMIT
		const offset1 = entry.offset ?? 1

		if (offset1 > 1) {
			return `(lines ${offset1}-${offset1 + limit - 1})`
		}

		// Always show the line limit, even when using the default
		return `(up to ${limit} lines)`
	}

	/**
	 * Build and push the final result to the tool output.
	 */
	private buildAndPushResult(task: Task, fileResults: FileResult[], pushToolResult: PushToolResult): void {
		const finalResult = fileResults
			.filter((r) => r.nativeContent)
			.map((r) => r.nativeContent)
			.join("\n\n---\n\n")

		const fileImageUrls = fileResults.flatMap((r) => r.imageDataUrls ?? [])

		let statusMessage = ""
		let feedbackImages: string[] = []

		const deniedWithFeedback = fileResults.find((r) => r.status === "denied" && r.feedbackText)

		if (deniedWithFeedback?.feedbackText) {
			statusMessage = formatResponse.toolDeniedWithFeedback(deniedWithFeedback.feedbackText)
			feedbackImages = deniedWithFeedback.feedbackImages || []
		} else if (task.didRejectTool) {
			statusMessage = formatResponse.toolDenied()
		} else {
			const approvedWithFeedback = fileResults.find((r) => r.status === "approved" && r.feedbackText)
			if (approvedWithFeedback?.feedbackText) {
				statusMessage = formatResponse.toolApprovedWithFeedback(approvedWithFeedback.feedbackText)
				feedbackImages = approvedWithFeedback.feedbackImages || []
			}
		}

		const allImages = [...feedbackImages, ...fileImageUrls]
		const finalModelSupportsImages = modelSeesImages(task.api.getModel().info, task.apiConfiguration)
		const imagesToInclude = finalModelSupportsImages ? allImages : []

		if (statusMessage || imagesToInclude.length > 0) {
			const result = formatResponse.toolResult(
				statusMessage || finalResult,
				imagesToInclude.length > 0 ? imagesToInclude : undefined,
			)

			if (typeof result === "string") {
				pushToolResult(statusMessage ? `${result}\n${finalResult}` : result)
			} else {
				if (statusMessage) {
					const textBlock = { type: "text" as const, text: finalResult }
					pushToolResult([...result, textBlock])
				} else {
					pushToolResult(result)
				}
			}
		} else {
			pushToolResult(finalResult)
		}
	}

	getReadFileToolDescription(blockName: string, blockParams: { path?: string }): string
	getReadFileToolDescription(blockName: string, nativeArgs: ReadFileParams): string
	getReadFileToolDescription(blockName: string, second: unknown): string {
		// One implementation with the read_file row of the tool descriptor table.
		return describeReadFile(blockName, second)
	}

	override async handlePartial(task: Task, block: ToolUse<"read_file">): Promise<void> {
		// Handle both legacy and new format for partial display
		let filePath = ""
		if (block.nativeArgs) {
			if (isLegacyReadFileParams(block.nativeArgs)) {
				// Legacy format - show first file
				filePath = block.nativeArgs.files[0]?.path ?? ""
			} else {
				filePath = block.nativeArgs.path ?? ""
			}
		}

		const fullPath = filePath ? path.resolve(task.cwd, filePath) : ""
		const sharedMessageProps: ClineSayTool = {
			tool: "readFile",
			path: getReadablePath(task.cwd, filePath),
			isOutsideWorkspace: filePath ? isPathOutsideWorkspace(fullPath) : false,
			// Stamp the native tool-call id so the finalized-duplicate dedup can
			// recognise this placeholder and the later complete card as one
			// invocation even though their payloads differ in text.
			toolCallId: block.id,
		}
		const partialMessage = JSON.stringify({
			...sharedMessageProps,
			content: undefined,
		} satisfies ClineSayTool)
		await task.ask("tool", partialMessage, block.partial).catch(ignorePartialAskRejection)
	}

	/**
	 * Execute legacy multi-file format for backward compatibility.
	 * This handles the old format: { files: [{ path: string, lineRanges?: [...] }] }
	 * Each entry becomes a single-file entry and goes through the same reading code as the
	 * new format, one approval per file.
	 */
	private async executeLegacy(fileEntries: FileEntry[], task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult } = callbacks

		const compact = isCompactProfile(task.apiConfiguration)

		if (!fileEntries || fileEntries.length === 0) {
			this.recordFailure(task, "read_file")
			const errorMsg = await task.sayAndCreateMissingParamError("read_file", "files")
			pushToolResult(compact ? compactResponses.missingParameter("read_file", "path") : `Error: ${errorMsg}`)
			return
		}

		const entries = fileEntries.map(legacyEntryToInternal)
		// Under compact a whole-file entry carries the compact limit, so the approval card names it.
		const readEntries = compact
			? entries.map((entry) => (entry.slices ? entry : { ...entry, limit: compactReadLimit(undefined) }))
			: entries

		// The legacy approval cards never carried the tool-call id: several cards of one call
		// must not be taken for duplicates of each other.
		await this.readEntries(task, readEntries, pushToolResult)
	}
}

/** Whether a char_offset asks for more than the start of a line; missing, null and 0 do not. */
function startsInsideLine(charOffset: number | undefined): boolean {
	return (charOffset ?? 1) > 1
}

/** Read the slices of one file one after another; together they hold at most about `maxChars` characters. */
function readSlicesWithin(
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
function legacyEntryToInternal(entry: FileEntry): InternalFileEntry {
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

export const readFileTool = new ReadFileTool()
