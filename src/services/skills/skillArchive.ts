import { createWriteStream } from "fs"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { Transform } from "stream"
import { pipeline } from "stream/promises"
import axios from "axios"
import JSZip from "jszip"

import { directoryExists } from "../roo-config"
import { assertSafeSkillSegment, type ParsedSkillSource } from "./skillSourceUrl"

const ARCHIVE_TIMEOUT_MS = 30_000
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
export const MAX_ARCHIVE_ENTRIES = 5_000
export const MAX_EXTRACTED_BYTES = 100 * 1024 * 1024

export function toPosix(p: string): string {
	return p.replace(/\\/g, "/")
}

export function isInsideRoot(target: string, root: string): boolean {
	return target === root || target.startsWith(root + path.sep)
}

/**
 * Resolves a parsed skill source (local directory or downloaded GitHub archive)
 * into a root directory for `fn`, cleaning up any temporary extraction folder
 * in `finally`.
 */
export async function withSkillSourceRoot<T>(
	parsed: ParsedSkillSource,
	refOverride: string | undefined,
	fn: (source: { rootDir: string; ref: string }) => Promise<T>,
): Promise<T> {
	let cleanup: (() => Promise<void>) | undefined
	try {
		let rootDir: string
		let ref = refOverride ?? parsed.ref ?? "main"

		if (parsed.kind === "local") {
			rootDir = parsed.localPath!
			if (!(await directoryExists(rootDir))) {
				throw new Error(`Local skill directory not found: ${rootDir}`)
			}
		} else {
			const downloaded = await downloadGithubArchiveToTemp(parsed.owner!, parsed.repo!, refOverride ?? parsed.ref)
			rootDir = downloaded.rootDir
			ref = downloaded.ref
			cleanup = downloaded.cleanup
		}

		return await fn({ rootDir, ref })
	} finally {
		if (cleanup) {
			await cleanup()
		}
	}
}

/**
 * Downloads a GitHub repository archive zip into a temporary directory with
 * strict zip-slip protection. Call `cleanup()` in a `finally` block.
 */
export async function downloadGithubArchiveToTemp(
	owner: string,
	repo: string,
	ref?: string,
): Promise<{ rootDir: string; ref: string; cleanup: () => Promise<void> }> {
	assertSafeSkillSegment(owner, "owner")
	assertSafeSkillSegment(repo, "repo")
	if (ref !== undefined) {
		assertSafeSkillSegment(ref, "ref", true)
	}
	const encodedOwner = encodeURIComponent(owner)
	const encodedRepo = encodeURIComponent(repo)
	const encodedRef = ref !== undefined ? ref.split("/").map(encodeURIComponent).join("/") : undefined

	const candidates =
		ref !== undefined && encodedRef !== undefined
			? [
					{
						url: `https://codeload.github.com/${encodedOwner}/${encodedRepo}/zip/refs/heads/${encodedRef}`,
						ref,
					},
					{
						url: `https://codeload.github.com/${encodedOwner}/${encodedRepo}/zip/refs/tags/${encodedRef}`,
						ref,
					},
					{ url: `https://codeload.github.com/${encodedOwner}/${encodedRepo}/zip/${encodedRef}`, ref },
				]
			: [
					{
						url: `https://codeload.github.com/${encodedOwner}/${encodedRepo}/zip/refs/heads/main`,
						ref: "main",
					},
					{
						url: `https://codeload.github.com/${encodedOwner}/${encodedRepo}/zip/refs/heads/master`,
						ref: "master",
					},
				]

	let archiveData: ArrayBuffer | undefined
	let resolvedRef = ref ?? "main"
	let lastError: unknown

	for (const candidate of candidates) {
		try {
			const response = await axios.get<ArrayBuffer>(candidate.url, {
				responseType: "arraybuffer",
				timeout: ARCHIVE_TIMEOUT_MS,
				maxContentLength: MAX_ARCHIVE_BYTES,
				maxBodyLength: MAX_ARCHIVE_BYTES,
			})
			archiveData = response.data
			resolvedRef = candidate.ref
			break
		} catch (error) {
			lastError = error
			const status = (error as { response?: { status?: number } })?.response?.status
			if (status && status !== 404) {
				throw error
			}
		}
	}

	if (!archiveData) {
		throw lastError instanceof Error
			? lastError
			: new Error(`Failed to download GitHub archive for ${owner}/${repo}`)
	}

	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "tumble-skill-"))
	const resolvedTempDir = path.resolve(tempDir)
	const cleanup = async () => {
		await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
	}

	try {
		const zip = await JSZip.loadAsync(archiveData)
		const entries = Object.values(zip.files)
		if (entries.length > MAX_ARCHIVE_ENTRIES) {
			throw new Error(`Archive entry count (${entries.length}) exceeds maximum allowed (${MAX_ARCHIVE_ENTRIES})`)
		}

		let topLevelDir: string | undefined
		let totalExtractedBytes = 0

		for (const entry of entries) {
			const entryName = toPosix(entry.name)
			if (!entryName) {
				continue
			}
			if (entryName.startsWith("/") || entryName.includes("\0") || entryName.split("/").includes("..")) {
				throw new Error(`Unsafe archive entry path rejected: ${entry.name}`)
			}

			const targetPath = path.resolve(resolvedTempDir, entryName)
			if (!isInsideRoot(targetPath, resolvedTempDir)) {
				throw new Error(`Unsafe archive entry path rejected: ${entry.name}`)
			}

			const firstSeg = entryName.split("/")[0]
			if (firstSeg && !topLevelDir) {
				topLevelDir = firstSeg
			}

			if (entry.dir) {
				await fs.mkdir(targetPath, { recursive: true })
			} else {
				const declaredSize = (entry as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize
				if (typeof declaredSize === "number" && totalExtractedBytes + declaredSize > MAX_EXTRACTED_BYTES) {
					throw new Error(`Archive extracted size exceeds maximum allowed (${MAX_EXTRACTED_BYTES} bytes)`)
				}
				totalExtractedBytes = await writeZipEntryWithLimit(
					entry,
					targetPath,
					totalExtractedBytes,
					MAX_EXTRACTED_BYTES,
				)
			}
		}

		const rootDir = topLevelDir ? path.join(resolvedTempDir, topLevelDir) : resolvedTempDir
		return { rootDir, ref: resolvedRef, cleanup }
	} catch (error) {
		await cleanup()
		throw error
	}
}

async function writeZipEntryWithLimit(
	entry: JSZip.JSZipObject,
	targetPath: string,
	bytesSoFar: number,
	maxBytes: number,
): Promise<number> {
	await fs.mkdir(path.dirname(targetPath), { recursive: true })
	let totalBytes = bytesSoFar

	if (typeof entry.nodeStream === "function") {
		const source = entry.nodeStream("nodebuffer") as NodeJS.ReadableStream & { destroy?: () => void }
		const sink = createWriteStream(targetPath)
		const limiter = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				totalBytes += chunk.byteLength
				if (totalBytes > maxBytes) {
					callback(new Error(`Archive extracted size exceeds maximum allowed (${maxBytes} bytes)`))
					return
				}
				callback(null, chunk)
			},
		})
		try {
			await pipeline(source, limiter, sink)
		} catch (error) {
			source.destroy?.()
			sink.destroy()
			await fs.rm(targetPath, { force: true }).catch(() => {})
			throw error
		}
		return totalBytes
	}

	const content = await entry.async("nodebuffer")
	totalBytes += content.byteLength
	if (totalBytes > maxBytes) {
		throw new Error(`Archive extracted size exceeds maximum allowed (${maxBytes} bytes)`)
	}
	await fs.writeFile(targetPath, content)
	return totalBytes
}
