import { createWriteStream } from "fs"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { Transform } from "stream"
import { pipeline } from "stream/promises"
import axios from "axios"
import grayMatter from "gray-matter"
import JSZip from "jszip"

import { normalizeSkillName, type DiscoveredSkillPreview } from "@tumble-code/types"
import { getGlobalRooDirectory, directoryExists, fileExists } from "../roo-config"
import { logger } from "../../utils/logging"

export const TUMBLE_SOURCE_FILENAME = ".tumble-source.json"

export interface TumbleSkillSourceMetadata {
	repoUrl: string
	sourceRepo?: string
	ref: string
	skillPath: string
	pluginRoot?: string
	originalName?: string
	normalizedName: string
	installedAt: string
	hasSharedPluginAssets?: boolean
}

export interface ParsedSkillSource {
	kind: "github" | "local"
	repoUrl: string
	owner?: string
	repo?: string
	sourceRepo?: string
	ref?: string
	subpath?: string
	localPath?: string
}

export interface DiscoveredSkill {
	id: string
	name: string
	originalName: string
	description: string
	skillDir: string
	skillMdPath: string
	/** POSIX relative path from repo root, or "." for a root SKILL.md. */
	skillPath: string
	/** POSIX relative path from repo root to the detected plugin root, if any. */
	pluginRoot?: string
	tags?: string[]
	triggers?: string[]
	author?: string
	license?: string
	version?: string
	disableModelInvocation?: boolean
	hasReferences: boolean
	hasScripts: boolean
	fileCount: number
}

export interface SkillSourcePreviewResult {
	url: string
	repoUrl: string
	ref: string
	sourceRepo?: string
	skills: DiscoveredSkillPreview[]
	error?: string
}

export interface InstallSkillsFromSourceOptions {
	repoUrl: string
	ref?: string
	skillPaths: string[]
	target: "global" | "project"
	workspacePath?: string
}

export interface InstallSkillsFromSourceResult {
	installed: Array<{ name: string; skillMdPath: string }>
	failed: Array<{ name: string; error: string }>
}

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	".venv",
	"venv",
	"dist",
	"build",
	"__pycache__",
	".turbo",
	"coverage",
])
const ARCHIVE_TIMEOUT_MS = 30_000
const MAX_DESCRIPTION_LENGTH = 1024
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
export const MAX_ARCHIVE_ENTRIES = 5_000
export const MAX_EXTRACTED_BYTES = 100 * 1024 * 1024

function toPosix(p: string): string {
	return p.replace(/\\/g, "/")
}

function isInsideRoot(target: string, root: string): boolean {
	return target === root || target.startsWith(root + path.sep)
}

function truncateDescription(desc: string): string {
	const trimmed = desc.replace(/\s+/g, " ").trim()
	if (trimmed.length <= MAX_DESCRIPTION_LENGTH) {
		return trimmed
	}
	return `${trimmed.slice(0, MAX_DESCRIPTION_LENGTH - 1).trimEnd()}…`
}

/**
 * Safely parses YAML frontmatter using gray-matter, falling back to simple
 * key/value extraction when a third-party SKILL.md has minor YAML quirks
 * (for example unquoted colons inside description values).
 */
export function parseSkillFrontmatter(raw: string): { data: Record<string, unknown>; content: string } {
	try {
		const parsed = grayMatter(raw)
		return {
			data: (parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown>,
			content: parsed.content ?? "",
		}
	} catch (error) {
		const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
		if (!match) {
			logger.warn("Failed to parse SKILL.md frontmatter:", error)
			return { data: {}, content: raw }
		}

		const [, fmBlock, body] = match
		const data: Record<string, unknown> = {}
		const lines = fmBlock.split(/\r?\n/)
		let currentKey: string | undefined

		for (const line of lines) {
			const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
			if (kv) {
				const [, key, rawVal] = kv
				currentKey = key
				const val = rawVal.trim().replace(/^["']|["']$/g, "")
				if (val === "true") data[key] = true
				else if (val === "false") data[key] = false
				else if (val !== ">" && val !== "|-" && val !== "|" && val !== ">-") data[key] = val
				else data[key] = ""
			} else if (currentKey && /^\s+/.test(line) && typeof data[currentKey] === "string") {
				const continuation = line.trim()
				if (continuation && !continuation.startsWith("-")) {
					data[currentKey] = `${data[currentKey]} ${continuation}`.trim()
				}
			}
		}

		return { data, content: body }
	}
}

function asStringArray(value: unknown): string[] | undefined {
	if (Array.isArray(value)) {
		const list = value
			.filter((entry): entry is string => typeof entry === "string")
			.map((entry) => entry.trim())
			.filter(Boolean)
		return list.length > 0 ? Array.from(new Set(list)) : undefined
	}
	if (typeof value === "string") {
		const list = value
			.split(",")
			.map((entry) => entry.trim())
			.filter(Boolean)
		return list.length > 0 ? Array.from(new Set(list)) : undefined
	}
	return undefined
}

export function extractOptionalSkillMetadata(frontmatter: Record<string, unknown>): {
	tags?: string[]
	triggers?: string[]
	author?: string
	license?: string
	version?: string
	disableModelInvocation?: boolean
} {
	const metadata =
		frontmatter.metadata && typeof frontmatter.metadata === "object"
			? (frontmatter.metadata as Record<string, unknown>)
			: undefined

	const tagCandidates = [
		...(asStringArray(frontmatter.tags) ?? []),
		...(asStringArray(metadata?.tags) ?? []),
		...(typeof metadata?.domain === "string" && metadata.domain.trim() ? [metadata.domain.trim()] : []),
		...(typeof metadata?.category === "string" && metadata.category.trim() ? [metadata.category.trim()] : []),
	]
	const tags = tagCandidates.length > 0 ? Array.from(new Set(tagCandidates)) : undefined

	const triggers = asStringArray(frontmatter.triggers) ?? asStringArray(metadata?.triggers)

	const authorRaw = frontmatter.author ?? metadata?.author
	const author = typeof authorRaw === "string" && authorRaw.trim() ? authorRaw.trim() : undefined

	const licenseRaw = frontmatter.license ?? metadata?.license
	const license = typeof licenseRaw === "string" && licenseRaw.trim() ? licenseRaw.trim() : undefined

	const versionRaw = frontmatter.version ?? metadata?.version
	const version = typeof versionRaw === "string" && versionRaw.trim() ? versionRaw.trim() : undefined

	const disableModelInvocation = frontmatter["disable-model-invocation"] === true ? true : undefined

	return {
		...(tags ? { tags } : {}),
		...(triggers ? { triggers } : {}),
		...(author ? { author } : {}),
		...(license ? { license } : {}),
		...(version ? { version } : {}),
		...(disableModelInvocation ? { disableModelInvocation } : {}),
	}
}

/**
 * Parses a GitHub shorthand (`owner/repo`), GitHub URL (repo, tree, blob),
 * raw GitHub URL, or local filesystem path into a structured skill source.
 */
export function parseSkillSourceUrl(input: string, options?: { allowLocal?: boolean }): ParsedSkillSource {
	const trimmed = input.trim()
	if (!trimmed) {
		throw new Error("Skill source URL or path is empty")
	}

	const allowLocal = options?.allowLocal ?? false

	// Local path check: absolute path or ~/...
	if (trimmed.startsWith("~/") || path.isAbsolute(trimmed)) {
		if (!allowLocal) {
			throw new Error("Local filesystem paths are not allowed for this source")
		}
		const resolved = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : path.resolve(trimmed)
		return {
			kind: "local",
			repoUrl: resolved,
			localPath: resolved,
		}
	}

	// GitHub shorthand: owner/repo or owner/repo/subpath
	const shorthand = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.+))?$/)
	if (shorthand && !trimmed.includes("://")) {
		const [, owner, rawRepo, subpath] = shorthand
		const repo = rawRepo.replace(/\.git$/, "")
		return {
			kind: "github",
			repoUrl: `https://github.com/${owner}/${repo}`,
			owner,
			repo,
			sourceRepo: `${owner}/${repo}`,
			subpath: subpath?.replace(/\/SKILL\.md$/i, "").replace(/^\/+|\/+$/g, "") || undefined,
		}
	}

	let parsed: URL
	try {
		parsed = new URL(trimmed)
	} catch {
		throw new Error(`Invalid skill source URL: ${trimmed}`)
	}

	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
	}

	const host = parsed.hostname.toLowerCase()
	const segments = parsed.pathname.split("/").filter(Boolean)

	if (host === "raw.githubusercontent.com" && segments.length >= 4) {
		const [owner, repo, ref, ...rest] = segments
		const subpath = rest
			.join("/")
			.replace(/\/SKILL\.md$/i, "")
			.replace(/^SKILL\.md$/i, "")
		return {
			kind: "github",
			repoUrl: `https://github.com/${owner}/${repo}`,
			owner,
			repo,
			sourceRepo: `${owner}/${repo}`,
			ref,
			subpath: subpath || undefined,
		}
	}

	if ((host === "github.com" || host === "www.github.com") && segments.length >= 2) {
		const owner = segments[0]
		const repo = segments[1].replace(/\.git$/, "")
		let ref: string | undefined
		let subpath: string | undefined

		if (segments.length >= 4 && (segments[2] === "tree" || segments[2] === "blob")) {
			ref = segments[3]
			const rest = segments.slice(4).join("/")
			subpath = rest.replace(/\/SKILL\.md$/i, "").replace(/^SKILL\.md$/i, "") || undefined
		}

		return {
			kind: "github",
			repoUrl: `https://github.com/${owner}/${repo}`,
			owner,
			repo,
			sourceRepo: `${owner}/${repo}`,
			ref,
			subpath,
		}
	}

	throw new Error(`Unsupported skill source URL (expected GitHub repository URL or owner/repo): ${trimmed}`)
}

async function countFilesRecursively(dir: string, cap = 200): Promise<number> {
	let count = 0
	const stack = [dir]
	while (stack.length > 0 && count < cap) {
		const current = stack.pop()!
		const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => [])
		for (const entry of entries) {
			if (entry.name.startsWith(".") && entry.name !== ".claude") continue
			if (SKIP_DIRS.has(entry.name)) continue
			const full = path.join(current, entry.name)
			if (entry.isDirectory()) {
				stack.push(full)
			} else if (entry.isFile()) {
				count++
			}
		}
	}
	return count
}

async function detectPluginRoot(skillDir: string, rootDir: string): Promise<string | undefined> {
	let current = path.dirname(skillDir)
	const normalizedRoot = path.resolve(rootDir)

	while (isInsideRoot(path.resolve(current), normalizedRoot)) {
		const claudePlugin = path.join(current, ".claude-plugin", "plugin.json")
		const rootPlugin = path.join(current, "plugin.json")
		if ((await fileExists(claudePlugin)) || (await fileExists(rootPlugin))) {
			const rel = toPosix(path.relative(normalizedRoot, current))
			return rel === "" ? "." : rel
		}
		if (path.resolve(current) === normalizedRoot) {
			break
		}
		current = path.dirname(current)
	}

	// Fallback: if skill sits under <prefix>/skills/<name>, treat <prefix> as plugin root if <prefix> !== root
	const rel = toPosix(path.relative(normalizedRoot, skillDir))
	const parts = rel.split("/")
	const skillsIdx = parts.lastIndexOf("skills")
	if (skillsIdx > 0 && skillsIdx < parts.length - 1) {
		return parts.slice(0, skillsIdx).join("/")
	}

	return undefined
}

/**
 * Recursively discovers all SKILL.md files under `rootDir`, resolving symlink
 * duplicates by realpath and deduplicating repeated copies of the same skill
 * inside one repository (keeping the richer directory).
 */
export async function discoverSkillsInDirectory(
	rootDir: string,
	context?: { repoUrl?: string; sourceRepo?: string; ref?: string },
): Promise<DiscoveredSkill[]> {
	const realRoot = await fs.realpath(rootDir)
	const seenRealDirs = new Set<string>()
	const candidates: DiscoveredSkill[] = []

	const walk = async (dir: string): Promise<void> => {
		const realDir = await fs.realpath(dir).catch(() => null)
		if (!realDir || !isInsideRoot(realDir, realRoot) || seenRealDirs.has(realDir)) {
			return
		}
		seenRealDirs.add(realDir)

		const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])

		// First check if this directory contains SKILL.md directly.
		const skillMdEntry = entries.find((e) => e.name === "SKILL.md" && (e.isFile() || e.isSymbolicLink()))
		if (skillMdEntry) {
			const skillMdPath = path.join(dir, skillMdEntry.name)
			const realSkillMd = await fs.realpath(skillMdPath).catch(() => null)
			if (realSkillMd && isInsideRoot(realSkillMd, realRoot) && (await fileExists(realSkillMd))) {
				const raw = await fs.readFile(realSkillMd, "utf-8")
				const { data: frontmatter, content } = parseSkillFrontmatter(raw)

				const relPath = toPosix(path.relative(realRoot, dir)) || "."
				const fallbackName =
					relPath === "." ? context?.sourceRepo?.split("/")[1] || path.basename(rootDir) : path.basename(dir)
				const originalName =
					typeof frontmatter.name === "string" && frontmatter.name.trim()
						? frontmatter.name.trim()
						: fallbackName
				const normalized = normalizeSkillName(originalName) || normalizeSkillName(fallbackName) || "skill"

				const rawDesc =
					typeof frontmatter.description === "string" && frontmatter.description.trim()
						? frontmatter.description
						: content
								.split(/\r?\n/)
								.map((l) => l.trim())
								.find((l) => l.length > 0 && !l.startsWith("#")) || `${originalName} skill`
				const description = truncateDescription(rawDesc)

				const optional = extractOptionalSkillMetadata(frontmatter)
				const hasReferences = await directoryExists(path.join(dir, "references"))
				const hasScripts = await directoryExists(path.join(dir, "scripts"))
				const pluginRoot = await detectPluginRoot(dir, realRoot)
				const fileCount = await countFilesRecursively(dir)

				candidates.push({
					id: normalized,
					name: normalized,
					originalName,
					description,
					skillDir: dir,
					skillMdPath,
					skillPath: relPath,
					...(pluginRoot ? { pluginRoot } : {}),
					...optional,
					hasReferences,
					hasScripts,
					fileCount,
				})
			}
		}

		for (const entry of entries) {
			if (SKIP_DIRS.has(entry.name)) continue
			// Allow `.claude` and `.agents` because repos like blender-skills and wondelai store skills there.
			if (entry.name.startsWith(".") && entry.name !== ".claude" && entry.name !== ".agents") continue
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				await walk(full)
			} else if (entry.isSymbolicLink()) {
				const stat = await fs.stat(full).catch(() => null)
				if (stat?.isDirectory()) {
					await walk(full)
				}
			}
		}
	}

	await walk(realRoot)

	// Deduplicate same normalized id within one repo, keeping the richer directory
	// (e.g. apple-design-skill has root SKILL.md with 123 HIG docs AND plugin/skills/apple-design/SKILL.md).
	const byId = new Map<string, DiscoveredSkill>()
	for (const skill of candidates) {
		const existing = byId.get(skill.id)
		if (!existing) {
			byId.set(skill.id, skill)
			continue
		}
		if (skill.fileCount > existing.fileCount) {
			byId.set(skill.id, skill)
		} else if (
			skill.fileCount === existing.fileCount &&
			(skill.hasReferences || skill.hasScripts) &&
			!(existing.hasReferences || existing.hasScripts)
		) {
			byId.set(skill.id, skill)
		}
	}

	return Array.from(byId.values()).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function toPreview(skill: DiscoveredSkill): DiscoveredSkillPreview {
	return {
		id: skill.id,
		name: skill.originalName || skill.name,
		description: skill.description,
		skillPath: skill.skillPath,
		...(skill.pluginRoot ? { pluginRoot: skill.pluginRoot } : {}),
		...(skill.tags ? { tags: skill.tags } : {}),
		...(skill.triggers ? { triggers: skill.triggers } : {}),
		...(skill.author ? { author: skill.author } : {}),
		...(skill.license ? { license: skill.license } : {}),
		...(skill.hasReferences ? { hasReferences: true } : {}),
		...(skill.hasScripts ? { hasScripts: true } : {}),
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
	const candidates = ref
		? [
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${ref}`, ref },
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/refs/tags/${ref}`, ref },
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/${ref}`, ref },
			]
		: [
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/main`, ref: "main" },
				{ url: `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/master`, ref: "master" },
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

/**
 * Discovers skills at a remote GitHub URL (`owner/repo`, repo URL, `/tree/...`,
 * `/blob/.../SKILL.md`, raw URL) and returns lightweight previews without
 * installing anything.
 */
export async function previewSkillSource(
	urlOrPath: string,
	options?: { allowLocal?: boolean },
): Promise<SkillSourcePreviewResult> {
	const parsed = parseSkillSourceUrl(urlOrPath, options)
	let cleanup: (() => Promise<void>) | undefined

	try {
		let rootDir: string
		let ref = parsed.ref ?? "main"

		if (parsed.kind === "local") {
			rootDir = parsed.localPath!
			if (!(await directoryExists(rootDir))) {
				throw new Error(`Local skill directory not found: ${rootDir}`)
			}
		} else {
			const downloaded = await downloadGithubArchiveToTemp(parsed.owner!, parsed.repo!, parsed.ref)
			rootDir = downloaded.rootDir
			ref = downloaded.ref
			cleanup = downloaded.cleanup
		}

		const discovered = await discoverSkillsInDirectory(rootDir, {
			repoUrl: parsed.repoUrl,
			sourceRepo: parsed.sourceRepo,
			ref,
		})

		const filtered = parsed.subpath
			? discovered.filter((s) => s.skillPath === parsed.subpath || s.skillPath.startsWith(`${parsed.subpath}/`))
			: discovered

		return {
			url: urlOrPath,
			repoUrl: parsed.repoUrl,
			ref,
			...(parsed.sourceRepo ? { sourceRepo: parsed.sourceRepo } : {}),
			skills: filtered.map(toPreview),
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return {
			url: urlOrPath,
			repoUrl: parsed.repoUrl,
			ref: parsed.ref ?? "main",
			...(parsed.sourceRepo ? { sourceRepo: parsed.sourceRepo } : {}),
			skills: [],
			error: message,
		}
	} finally {
		if (cleanup) {
			await cleanup()
		}
	}
}

async function copyDirectory(
	src: string,
	dest: string,
	rootDir?: string,
	seenRealDirs: Set<string> = new Set(),
): Promise<void> {
	const realRoot = await fs.realpath(rootDir ?? src).catch(() => null)
	const realSrc = await fs.realpath(src).catch(() => null)
	if (!realRoot || !realSrc || !isInsideRoot(realSrc, realRoot) || seenRealDirs.has(realSrc)) {
		return
	}

	seenRealDirs.add(realSrc)
	try {
		await fs.mkdir(dest, { recursive: true })
		const entries = await fs.readdir(src, { withFileTypes: true })
		for (const entry of entries) {
			if (SKIP_DIRS.has(entry.name)) continue
			const srcPath = path.join(src, entry.name)
			const destPath = path.join(dest, entry.name)
			if (entry.isDirectory()) {
				await copyDirectory(srcPath, destPath, realRoot, seenRealDirs)
			} else if (entry.isFile()) {
				const realFile = await fs.realpath(srcPath).catch(() => null)
				if (!realFile || !isInsideRoot(realFile, realRoot)) continue
				await fs.copyFile(realFile, destPath)
			} else if (entry.isSymbolicLink()) {
				const realTarget = await fs.realpath(srcPath).catch(() => null)
				if (!realTarget || !isInsideRoot(realTarget, realRoot)) continue
				const stat = await fs.stat(realTarget).catch(() => null)
				if (!stat) continue
				if (stat.isDirectory()) {
					await copyDirectory(realTarget, destPath, realRoot, seenRealDirs)
				} else if (stat.isFile()) {
					await fs.copyFile(realTarget, destPath)
				}
			}
		}
	} finally {
		seenRealDirs.delete(realSrc)
	}
}

/**
 * Copies referenced plugin-root or sibling skill assets into `<destSkillDir>/_plugin/`
 * so `${CLAUDE_PLUGIN_ROOT}` and relative `../<other-skill>/...` references continue
 * working locally without modifying the original SKILL.md.
 */
async function copySharedPluginAssetsIfNeeded(
	skill: DiscoveredSkill,
	repoRoot: string,
	destSkillDir: string,
): Promise<boolean> {
	const rawSkillMd = await fs.readFile(skill.skillMdPath, "utf-8").catch(() => "")
	if (!rawSkillMd) return false

	const pluginRootRel = skill.pluginRoot
	const pluginRootAbs = pluginRootRel
		? pluginRootRel === "."
			? repoRoot
			: path.join(repoRoot, pluginRootRel)
		: undefined
	const realPluginRoot = pluginRootAbs ? await fs.realpath(pluginRootAbs).catch(() => null) : null

	let copiedAny = false
	const pluginDest = path.join(destSkillDir, "_plugin")

	// 1. Copy paths explicitly referenced via ${CLAUDE_PLUGIN_ROOT}/<relPath>
	if (pluginRootAbs) {
		const pluginRefs = new Set<string>()
		for (const match of rawSkillMd.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_./-]+)/g)) {
			const refPath = match[1].replace(/\/+$/, "")
			if (!refPath || refPath.includes("<") || refPath.includes("..")) continue
			pluginRefs.add(refPath)
		}

		for (const refPath of pluginRefs) {
			if (!realPluginRoot) break
			// If it points into a directory with wildcards or file inside references/, copy the parent dir too
			const absRef = path.join(pluginRootAbs, refPath)
			const resolvedAbs = path.resolve(absRef)
			if (!isInsideRoot(resolvedAbs, path.resolve(pluginRootAbs))) continue
			const realRef = await fs.realpath(resolvedAbs).catch(() => null)
			if (!realRef || !isInsideRoot(realRef, realPluginRoot)) continue

			const stat = await fs.stat(realRef).catch(() => null)
			if (!stat) continue

			const target = path.join(pluginDest, refPath)
			if (stat.isDirectory()) {
				await copyDirectory(realRef, target, realPluginRoot)
				copiedAny = true
			} else if (stat.isFile()) {
				await fs.mkdir(path.dirname(target), { recursive: true })
				await fs.copyFile(realRef, target)
				copiedAny = true
			}
		}
	}

	// 2. Copy sibling skill directories explicitly referenced via ../<sibling>/
	const siblingRefs = new Set<string>()
	for (const match of rawSkillMd.matchAll(/(?:\.\.\/)([A-Za-z0-9_.-]+)(?:\/|$)/g)) {
		const siblingName = match[1]
		if (siblingName && siblingName !== "." && siblingName !== "..") {
			siblingRefs.add(siblingName)
		}
	}

	const realRepoRoot = await fs.realpath(repoRoot).catch(() => null)
	const parentDir = path.dirname(skill.skillDir)
	for (const siblingName of siblingRefs) {
		if (!realRepoRoot) break
		const siblingAbs = path.resolve(parentDir, siblingName)
		if (siblingAbs === path.resolve(skill.skillDir)) continue
		if (!isInsideRoot(siblingAbs, realRepoRoot)) continue
		const realSibling = await fs.realpath(siblingAbs).catch(() => null)
		if (!realSibling || !isInsideRoot(realSibling, realRepoRoot)) continue
		if (!(await directoryExists(realSibling))) continue

		const relFromPluginRoot = realPluginRoot
			? toPosix(path.relative(realPluginRoot, realSibling))
			: path.join("..", siblingName)
		if (relFromPluginRoot.startsWith("..")) {
			// Place under _plugin/siblings/<name> if outside pluginRoot
			await copyDirectory(realSibling, path.join(pluginDest, "siblings", siblingName), realRepoRoot)
		} else {
			await copyDirectory(realSibling, path.join(pluginDest, relFromPluginRoot), realRepoRoot)
		}
		copiedAny = true
	}

	return copiedAny
}

/**
 * Installs one or more skills from a GitHub repo or local directory into
 * `<baseDir>/skills/<normalizedName>/`, preserving original `SKILL.md` intact
 * and writing a `.tumble-source.json` sidecar for provenance and runtime adaptation.
 */
export async function installSkillsFromSource(
	options: InstallSkillsFromSourceOptions,
	opts?: { allowLocal?: boolean },
): Promise<InstallSkillsFromSourceResult> {
	const { repoUrl, ref, skillPaths, target, workspacePath } = options
	if (!skillPaths || skillPaths.length === 0) {
		return { installed: [], failed: [] }
	}

	let baseDir: string
	if (target === "global") {
		baseDir = getGlobalRooDirectory()
	} else {
		if (!workspacePath) {
			throw new Error("No workspace folder found for project skill installation")
		}
		baseDir = path.join(workspacePath, ".roo")
	}

	const skillsDir = path.join(baseDir, "skills")
	await fs.mkdir(skillsDir, { recursive: true })

	const parsed = parseSkillSourceUrl(repoUrl, opts)
	let cleanup: (() => Promise<void>) | undefined

	const installed: Array<{ name: string; skillMdPath: string }> = []
	const failed: Array<{ name: string; error: string }> = []

	try {
		let rootDir: string
		let resolvedRef = ref ?? parsed.ref ?? "main"

		if (parsed.kind === "local") {
			rootDir = parsed.localPath!
			if (!(await directoryExists(rootDir))) {
				throw new Error(`Local skill directory not found: ${rootDir}`)
			}
		} else {
			const downloaded = await downloadGithubArchiveToTemp(parsed.owner!, parsed.repo!, ref ?? parsed.ref)
			rootDir = downloaded.rootDir
			resolvedRef = downloaded.ref
			cleanup = downloaded.cleanup
		}

		const discovered = await discoverSkillsInDirectory(rootDir, {
			repoUrl: parsed.repoUrl,
			sourceRepo: parsed.sourceRepo,
			ref: resolvedRef,
		})

		const byPath = new Map(discovered.map((s) => [s.skillPath, s]))

		for (const requestedPath of skillPaths) {
			const normalizedPath = toPosix(requestedPath).replace(/^\/+|\/+$/g, "") || "."
			const skill = byPath.get(normalizedPath)
			if (!skill) {
				failed.push({ name: normalizedPath, error: `Skill not found at path "${normalizedPath}"` })
				continue
			}

			const destDir = path.join(skillsDir, skill.id)
			let stageDir: string | undefined
			const backupDir = path.join(
				skillsDir,
				`.${skill.id}.backup-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			)
			let movedOldToBackup = false

			try {
				stageDir = await fs.mkdtemp(path.join(skillsDir, `.${skill.id}.staging-`))
				await copyDirectory(skill.skillDir, stageDir, rootDir)

				const hasSharedPluginAssets = await copySharedPluginAssetsIfNeeded(skill, rootDir, stageDir)

				const sidecar: TumbleSkillSourceMetadata = {
					repoUrl: parsed.repoUrl,
					...(parsed.sourceRepo ? { sourceRepo: parsed.sourceRepo } : {}),
					ref: resolvedRef,
					skillPath: skill.skillPath,
					...(hasSharedPluginAssets
						? { pluginRoot: "_plugin" }
						: skill.pluginRoot
							? { pluginRoot: skill.pluginRoot }
							: {}),
					originalName: skill.originalName,
					normalizedName: skill.id,
					installedAt: new Date().toISOString(),
					...(hasSharedPluginAssets ? { hasSharedPluginAssets: true } : {}),
				}

				await fs.writeFile(
					path.join(stageDir, TUMBLE_SOURCE_FILENAME),
					JSON.stringify(sidecar, null, 2),
					"utf-8",
				)

				if (await directoryExists(destDir)) {
					await fs.rename(destDir, backupDir)
					movedOldToBackup = true
				}

				await fs.rename(stageDir, destDir)

				if (movedOldToBackup) {
					await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {})
				}

				installed.push({ name: skill.id, skillMdPath: path.join(destDir, "SKILL.md") })
			} catch (error) {
				if (movedOldToBackup && !(await directoryExists(destDir))) {
					await fs.rename(backupDir, destDir).catch(() => {})
				}
				if (stageDir) {
					await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {})
				}
				failed.push({
					name: skill.id,
					error: error instanceof Error ? error.message : String(error),
				})
			}
		}

		return { installed, failed }
	} finally {
		if (cleanup) {
			await cleanup()
		}
	}
}

/**
 * Reads the optional `.tumble-source.json` sidecar for an installed skill.
 */
export async function readSkillSourceSidecar(skillDir: string): Promise<TumbleSkillSourceMetadata | null> {
	const sidecarPath = path.join(skillDir, TUMBLE_SOURCE_FILENAME)
	try {
		const raw = await fs.readFile(sidecarPath, "utf-8")
		const parsed = JSON.parse(raw)
		if (parsed && typeof parsed === "object" && typeof parsed.normalizedName === "string") {
			return parsed as TumbleSkillSourceMetadata
		}
		return null
	} catch {
		return null
	}
}

/**
 * Expands runtime path variables in external skill instructions without modifying
 * the original `SKILL.md` on disk.
 */
export function expandSkillRuntimeVariables(body: string, context: { skillDir: string; pluginRoot?: string }): string {
	const pluginRoot = context.pluginRoot || context.skillDir
	return body
		.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, pluginRoot)
		.replace(/\$\{CLAUDE_SKILL_DIR\}/g, context.skillDir)
		.replace(/\$\{SKILL_DIR\}/g, context.skillDir)
		.replace(/<skill-dir>/g, context.skillDir)
}
