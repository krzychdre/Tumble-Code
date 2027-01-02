import * as fs from "fs/promises"
import * as path from "path"

import { getGlobalRooDirectory, directoryExists } from "../roo-config"
import { isInsideRoot, toPosix, withSkillSourceRoot } from "./skillArchive"
import { discoverSkillsInDirectory, SKIP_DIRS, type DiscoveredSkill } from "./skillDiscovery"
import { parseSkillSourceUrl } from "./skillSourceUrl"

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
	const installed: Array<{ name: string; skillMdPath: string }> = []
	const failed: Array<{ name: string; error: string }> = []

	return withSkillSourceRoot(parsed, ref, async ({ rootDir, ref: resolvedRef }) => {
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
	})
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
