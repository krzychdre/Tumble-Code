import * as fs from "fs/promises"
import * as path from "path"
import grayMatter from "gray-matter"

import { normalizeSkillName, type DiscoveredSkillPreview } from "@tumble-code/types"
import { directoryExists, fileExists } from "../roo-config"
import { logger } from "../../utils/logging"
import { isInsideRoot, toPosix } from "./skillArchive"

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

export const SKIP_DIRS = new Set([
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
const MAX_DESCRIPTION_LENGTH = 1024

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

export function toSkillPreview(skill: DiscoveredSkill): DiscoveredSkillPreview {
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
