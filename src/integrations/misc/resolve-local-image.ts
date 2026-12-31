import * as fsSync from "fs"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { imageFileSize } from "@tumble-code/core"

import { isPathWithin, realPathOf } from "../../utils/pathUtils"

const MAX_WEBVIEW_IMAGE_BYTES = 32 * 1024 * 1024
const MAX_DATA_URI_IMAGE_BYTES = 20 * 1024 * 1024
const INITIAL_HEADER_BYTES = 64
const EXTENDED_JPEG_HEADER_BYTES = 65536
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"])

const WINDOWS_DRIVE_OR_UNC = /^(?:[a-zA-Z]:[\\/]|\\\\)/
const URL_SCHEME = /^[a-zA-Z][a-zA-Z\d+\-.]+:/
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/

export interface ResolveLocalImageOptions {
	rawSrc: string
	cwd: string
	webview?: Pick<vscode.Webview, "asWebviewUri" | "options">
	localResourceRoots?: readonly vscode.Uri[]
}

export interface ResolvedLocalImage {
	src: string
	uri: string | null
	filePath?: string
	error?: string
}

/** Expands a leading `~`, `~/`, or `~\` to the current user's home directory. */
export function expandHomePath(filePath: string): string {
	if (filePath === "~") {
		return os.homedir()
	}
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return path.join(os.homedir(), filePath.slice(2))
	}
	return filePath
}

function tryDecodeURIComponent(value: string): string {
	try {
		return decodeURIComponent(value)
	} catch {
		return value
	}
}

/**
 * Normalizes a Markdown image destination to an absolute local filesystem path,
 * or returns `undefined` for remote/unsupported/empty/unresolvable paths.
 */
export function normalizeMarkdownImagePath(rawSrc: string, cwd: string): string | undefined {
	const trimmed = rawSrc.trim()
	if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || /^data:/i.test(trimmed)) {
		return undefined
	}

	let candidate: string
	if (/^file:/i.test(trimmed)) {
		const stripped = /^file:\/\//i.test(trimmed)
			? trimmed.replace(/^file:\/\//i, "")
			: trimmed.replace(/^file:/i, "")
		candidate = tryDecodeURIComponent(stripped)
		if (/^\/[a-zA-Z]:[\\/]/.test(candidate)) {
			candidate = candidate.slice(1)
		}
		if (!candidate) {
			return undefined
		}
	} else {
		if (URL_SCHEME.test(trimmed)) {
			return undefined
		}
		candidate = tryDecodeURIComponent(trimmed)
	}

	let resolved = expandHomePath(candidate)

	if (!path.isAbsolute(resolved) && !WINDOWS_DRIVE_OR_UNC.test(resolved)) {
		if (!cwd) {
			return undefined
		}
		resolved = path.resolve(cwd, resolved)
	}

	if (/[?#]/.test(resolved) && !fsSync.existsSync(resolved)) {
		const withoutQueryOrHash = resolved.replace(/[?#].*$/, "")
		if (withoutQueryOrHash && fsSync.existsSync(withoutQueryOrHash)) {
			resolved = withoutQueryOrHash
		}
	}

	return resolved
}

function isJpegSignature(bytes: Uint8Array): boolean {
	return bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8
}

async function readValidImageMime(filePath: string, fileSize: number): Promise<string | undefined> {
	const handle = await fs.open(filePath, "r")
	try {
		const headerSize = Math.min(INITIAL_HEADER_BYTES, fileSize)
		const headerBuf = Buffer.alloc(headerSize)
		const { bytesRead } = await handle.read(headerBuf, 0, headerSize, 0)
		let header = imageFileSize(headerBuf.subarray(0, bytesRead))

		// Real JPEGs can place EXIF/APP/ICC segments before the SOF marker.
		if (!header && isJpegSignature(headerBuf.subarray(0, bytesRead)) && fileSize > INITIAL_HEADER_BYTES) {
			const extendedSize = Math.min(EXTENDED_JPEG_HEADER_BYTES, fileSize)
			const extendedBuf = Buffer.alloc(extendedSize)
			const { bytesRead: extendedRead } = await handle.read(extendedBuf, 0, extendedSize, 0)
			header = imageFileSize(extendedBuf.subarray(0, extendedRead))
		}

		return header && ALLOWED_IMAGE_MIMES.has(header.mime) ? header.mime : undefined
	} finally {
		await handle.close()
	}
}

function isExistingRasterImageFile(filePath: string): boolean {
	const stat = fsSync.statSync(filePath, { throwIfNoEntry: false })
	if (!stat?.isFile() || stat.size <= 0) {
		return false
	}

	let fd: number | undefined
	try {
		fd = fsSync.openSync(filePath, "r")
		const headerSize = Math.min(INITIAL_HEADER_BYTES, stat.size)
		const headerBuf = Buffer.alloc(headerSize)
		const bytesRead = fsSync.readSync(fd, headerBuf, 0, headerSize, 0)
		let header = imageFileSize(headerBuf.subarray(0, bytesRead))

		if (!header && isJpegSignature(headerBuf.subarray(0, bytesRead)) && stat.size > INITIAL_HEADER_BYTES) {
			const extendedSize = Math.min(EXTENDED_JPEG_HEADER_BYTES, stat.size)
			const extendedBuf = Buffer.alloc(extendedSize)
			const extendedRead = fsSync.readSync(fd, extendedBuf, 0, extendedSize, 0)
			header = imageFileSize(extendedBuf.subarray(0, extendedRead))
		}

		return header !== undefined && ALLOWED_IMAGE_MIMES.has(header.mime)
	} catch {
		return false
	} finally {
		if (fd !== undefined) {
			fsSync.closeSync(fd)
		}
	}
}

/**
 * Resolves a local Markdown image source for display in a VS Code webview.
 * Uses `asWebviewUri` (with an mtime cache-buster) when the real file path lies
 * inside `localResourceRoots`, and falls back to a validated base64 `data:` URI
 * otherwise.
 */
export async function resolveLocalImageForWebview(options: ResolveLocalImageOptions): Promise<ResolvedLocalImage> {
	const { rawSrc, cwd, webview, localResourceRoots } = options
	const targetPath = normalizeMarkdownImagePath(rawSrc, cwd)
	if (!targetPath) {
		return { src: rawSrc, uri: null, error: "Invalid image path" }
	}

	let stat: fsSync.Stats
	try {
		stat = await fs.stat(targetPath)
	} catch (error) {
		return { src: rawSrc, uri: null, error: error instanceof Error ? error.message : String(error) }
	}

	if (!stat.isFile()) {
		return { src: rawSrc, uri: null, error: "Image path is not a file" }
	}
	if (stat.size <= 0) {
		return { src: rawSrc, uri: null, error: "Image file is empty" }
	}
	if (stat.size > MAX_WEBVIEW_IMAGE_BYTES) {
		return { src: rawSrc, uri: null, error: "Image too large" }
	}

	const realFile = realPathOf(targetPath)

	let mime: string | undefined
	try {
		mime = await readValidImageMime(realFile, stat.size)
	} catch (error) {
		return { src: rawSrc, uri: null, error: error instanceof Error ? error.message : String(error) }
	}

	if (!mime) {
		return { src: rawSrc, uri: null, error: "Unsupported or invalid image format" }
	}

	const roots = localResourceRoots ?? webview?.options?.localResourceRoots ?? []
	const insideRoot = webview !== undefined && roots.some((root) => isPathWithin(realFile, realPathOf(root.fsPath)))

	if (insideRoot) {
		const webviewUri = webview.asWebviewUri(vscode.Uri.file(realFile)).toString()
		const uri = `${webviewUri}${webviewUri.includes("?") ? "&" : "?"}t=${Math.floor(stat.mtimeMs)}`
		return { src: rawSrc, uri, filePath: realFile }
	}

	if (stat.size > MAX_DATA_URI_IMAGE_BYTES) {
		return { src: rawSrc, uri: null, error: "Image too large" }
	}

	try {
		const bytes = await fs.readFile(realFile)
		return { src: rawSrc, uri: `data:${mime};base64,${bytes.toString("base64")}`, filePath: realFile }
	} catch (error) {
		return { src: rawSrc, uri: null, error: error instanceof Error ? error.message : String(error) }
	}
}

function rewriteInlineImagesInLine(line: string, cwd: string): string {
	let result = ""
	let i = 0

	while (i < line.length) {
		const start = line.indexOf("![", i)
		if (start === -1) {
			result += line.slice(i)
			break
		}

		// Preserve escaped image syntax (`\![alt](src)`).
		if (start > 0 && line[start - 1] === "\\") {
			result += line.slice(i, start + 2)
			i = start + 2
			continue
		}

		const altEnd = line.indexOf("](", start + 2)
		if (altEnd === -1) {
			result += line.slice(i)
			break
		}

		let cursor = altEnd + 2
		while (cursor < line.length && (line[cursor] === " " || line[cursor] === "\t")) {
			cursor++
		}

		let targetStart = cursor
		let targetEnd = cursor
		let target = ""
		let suffixStart = -1

		if (line[cursor] === "<") {
			const angleEnd = line.indexOf(">", cursor + 1)
			if (angleEnd === -1) {
				result += line.slice(i, altEnd + 2)
				i = altEnd + 2
				continue
			}
			targetStart = cursor
			target = line.slice(cursor + 1, angleEnd)
			targetEnd = angleEnd + 1
			cursor = targetEnd
		} else {
			let parenDepth = 0
			while (cursor < line.length) {
				const ch = line[cursor]
				if (ch === "\\") {
					cursor += 2
					continue
				}
				if (ch === "(") {
					parenDepth++
				} else if (ch === ")") {
					if (parenDepth === 0) {
						break
					}
					parenDepth--
				} else if (ch === " " || ch === "\t") {
					break
				}
				cursor++
			}
			target = line.slice(targetStart, cursor)
			targetEnd = cursor
		}

		// Optional whitespace + title before closing `)`.
		while (cursor < line.length && (line[cursor] === " " || line[cursor] === "\t")) {
			cursor++
		}
		if (line[cursor] === '"' || line[cursor] === "'") {
			const quote = line[cursor]
			cursor++
			while (cursor < line.length && line[cursor] !== quote) {
				cursor += line[cursor] === "\\" ? 2 : 1
			}
			if (cursor < line.length) {
				cursor++
			}
			while (cursor < line.length && (line[cursor] === " " || line[cursor] === "\t")) {
				cursor++
			}
		}

		if (line[cursor] !== ")") {
			result += line.slice(i, altEnd + 2)
			i = altEnd + 2
			continue
		}

		suffixStart = targetEnd
		const closeIndex = cursor
		const resolved = normalizeMarkdownImagePath(target, cwd)

		if (resolved && isExistingRasterImageFile(resolved)) {
			const fileUri = vscode.Uri.file(resolved).toString()
			const formattedUri = /[\s()]/.test(fileUri) ? `<${fileUri}>` : fileUri
			result += line.slice(i, targetStart) + formattedUri + line.slice(suffixStart, closeIndex + 1)
		} else {
			result += line.slice(i, closeIndex + 1)
		}

		i = closeIndex + 1
	}

	return result
}

/**
 * Rewrites local Markdown image destinations to `file://` URIs so a preview
 * opened from a temp directory can still resolve relative local images.
 * Fenced code blocks are left untouched.
 */
export function rewriteMarkdownLocalImagesForPreview(markdown: string, cwd: string): string {
	const parts = markdown.split(/(\r?\n)/)
	let fenceChar: string | undefined
	let fenceLen = 0

	for (let idx = 0; idx < parts.length; idx += 2) {
		const line = parts[idx]
		if (fenceChar) {
			const closePattern = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`)
			if (closePattern.test(line)) {
				fenceChar = undefined
				fenceLen = 0
			}
			continue
		}

		const openMatch = FENCE_OPEN.exec(line)
		if (openMatch) {
			fenceChar = openMatch[1][0]
			fenceLen = openMatch[1].length
			continue
		}

		parts[idx] = rewriteInlineImagesInLine(line, cwd)
	}

	return parts.join("")
}
