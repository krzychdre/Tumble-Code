import fs from "fs/promises"
import path from "path"
import * as os from "os"
import { Dirent } from "fs"

import { isLanguage, SETTINGS_DEFAULTS, LANGUAGES } from "@tumble-code/types"

import type { SystemPromptSettings } from "../types"

import { RooDirectoryResolver } from "../../../services/roo-config/RooDirectoryResolver"
import { getGlobalRooDirectory } from "../../../services/roo-config"

const MAX_DEPTH = 5
const MAX_RULE_FILE_BYTES = 128 * 1024 // 128 KiB per rule file
const MAX_TOTAL_RULES_BYTES = 512 * 1024 // 512 KiB total rule content

/**
 * Returns true iff `targetRealPath` is equal to or contained within `rootRealPath`.
 */
function isPathWithinRoot(targetRealPath: string, rootRealPath: string): boolean {
	const relative = path.relative(rootRealPath, targetRealPath)
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

async function resolveAllowedRoot(rootPath: string): Promise<string | undefined> {
	try {
		return await fs.realpath(rootPath)
	} catch {
		return undefined
	}
}

async function isContainedWithinRoot(filePath: string, allowedRootReal: string): Promise<string | undefined> {
	try {
		const realPath = await fs.realpath(filePath)
		return isPathWithinRoot(realPath, allowedRootReal) ? realPath : undefined
	} catch {
		return undefined
	}
}

/**
 * Safely read a file and return its trimmed content, bounded by `MAX_RULE_FILE_BYTES`.
 */
async function safeReadFile(filePath: string): Promise<string> {
	try {
		let size: number | undefined
		try {
			const stats = await fs.stat(filePath)
			if (stats.isDirectory()) {
				return ""
			}
			size = stats.size
		} catch (err) {
			const errorCode = (err as NodeJS.ErrnoException).code
			if (errorCode === "ENOENT" || errorCode === "EISDIR") {
				return ""
			}
			// Defer other errors (e.g. EACCES) to fs.readFile below so behavior stays consistent.
		}

		if (size !== undefined && size > MAX_RULE_FILE_BYTES) {
			const handle = await fs.open(filePath, "r")
			try {
				const buffer = Buffer.alloc(MAX_RULE_FILE_BYTES)
				const { bytesRead } = await handle.read(buffer, 0, MAX_RULE_FILE_BYTES, 0)
				return buffer.subarray(0, bytesRead).toString("utf-8").trim()
			} finally {
				await handle.close()
			}
		}

		const content = await fs.readFile(filePath, "utf-8")
		if (Buffer.byteLength(content, "utf-8") > MAX_RULE_FILE_BYTES) {
			return Buffer.from(content, "utf-8").subarray(0, MAX_RULE_FILE_BYTES).toString("utf-8").trim()
		}
		return content.trim()
	} catch (err) {
		const errorCode = (err as NodeJS.ErrnoException).code
		if (!errorCode || !["ENOENT", "EISDIR"].includes(errorCode)) {
			throw err
		}
		return ""
	}
}

/**
 * Read a rule file only when its realpath stays inside `allowedRootReal`.
 */
async function safeReadContainedFile(filePath: string, allowedRootReal: string | undefined): Promise<string> {
	if (!allowedRootReal) {
		return ""
	}
	const realPath = await isContainedWithinRoot(filePath, allowedRootReal)
	if (!realPath) {
		return ""
	}
	return safeReadFile(realPath)
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes without returning more than `maxBytes`.
 */
function capUtf8Bytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) {
		return ""
	}
	const buf = Buffer.from(text, "utf-8")
	if (buf.length <= maxBytes) {
		return text
	}
	return buf.subarray(0, maxBytes).toString("utf-8")
}

/**
 * Check if a directory exists
 */
async function directoryExists(dirPath: string): Promise<boolean> {
	try {
		const stats = await fs.stat(dirPath)
		return stats.isDirectory()
	} catch (err) {
		return false
	}
}

/**
 * Recursively resolve directory entries and collect file paths
 */
async function resolveDirectoryEntry(
	entry: Dirent,
	dirPath: string,
	fileInfo: Array<{ originalPath: string; resolvedPath: string }>,
	depth: number,
	allowedRootReal: string,
	visited: Set<string>,
): Promise<void> {
	// Avoid cyclic symlinks
	if (depth > MAX_DEPTH) {
		return
	}

	const fullPath = path.resolve(entry.parentPath || dirPath, entry.name)
	if (entry.isFile()) {
		const realPath = await isContainedWithinRoot(fullPath, allowedRootReal)
		if (!realPath || visited.has(realPath)) {
			return
		}
		visited.add(realPath)
		fileInfo.push({ originalPath: fullPath, resolvedPath: realPath })
	} else if (entry.isSymbolicLink()) {
		// Await the resolution of the symbolic link
		await resolveSymLink(fullPath, fileInfo, depth + 1, allowedRootReal, visited)
	}
}

/**
 * Recursively resolve a symbolic link and collect file paths contained within `allowedRootReal`.
 */
async function resolveSymLink(
	symlinkPath: string,
	fileInfo: Array<{ originalPath: string; resolvedPath: string }>,
	depth: number,
	allowedRootReal: string,
	visited: Set<string>,
): Promise<void> {
	// Avoid cyclic symlinks
	if (depth > MAX_DEPTH) {
		return
	}
	try {
		// Get the symlink target
		const linkTarget = await fs.readlink(symlinkPath)
		// Resolve the target path relative to the symlink's real parent directory.
		// We must use realpath on the parent directory because the symlink itself
		// may be inside a symlinked directory. Relative symlink targets are resolved
		// by the filesystem relative to the symlink's actual location, not the path
		// used to access it.
		const symlinkDir = path.dirname(symlinkPath)
		let realSymlinkDir: string
		try {
			realSymlinkDir = await fs.realpath(symlinkDir)
		} catch {
			realSymlinkDir = symlinkDir
		}
		const resolvedTarget = path.resolve(realSymlinkDir, linkTarget)

		// Enforce realpath containment within the allowed root (blocks symlinks escaping
		// workspace cwd / global .roo dir, e.g. `.roo/rules/r.md -> ~/.ssh/id_rsa`).
		const realTarget = await isContainedWithinRoot(resolvedTarget, allowedRootReal)
		if (!realTarget || visited.has(realTarget)) {
			return
		}
		visited.add(realTarget)

		// Check if the target is a file
		const stats = await fs.stat(realTarget)
		if (stats.isFile()) {
			// For symlinks to files, store the symlink path as original and real target as resolved
			fileInfo.push({
				originalPath: symlinkPath,
				resolvedPath: realTarget,
			})
		} else if (stats.isDirectory()) {
			const anotherEntries = await fs.readdir(realTarget, {
				withFileTypes: true,
				recursive: true,
			})
			// Collect promises for recursive calls within the directory
			const directoryPromises: Promise<void>[] = []
			for (const anotherEntry of anotherEntries) {
				directoryPromises.push(
					resolveDirectoryEntry(anotherEntry, realTarget, fileInfo, depth + 1, allowedRootReal, visited),
				)
			}
			// Wait for all entries in the resolved directory to be processed
			await Promise.all(directoryPromises)
		}
	} catch (err) {
		// Skip invalid symlinks
	}
}

/**
 * Read all text files from a directory in alphabetical order, enforcing realpath containment
 * within `allowedRoot` and bounding total bytes read.
 */
async function readTextFilesFromDirectory(
	dirPath: string,
	allowedRoot: string,
	remainingBytes: { value: number } = { value: MAX_TOTAL_RULES_BYTES },
): Promise<Array<{ filename: string; content: string }>> {
	try {
		if (remainingBytes.value <= 0) {
			return []
		}
		const allowedRootReal = await resolveAllowedRoot(allowedRoot)
		if (!allowedRootReal) {
			return []
		}
		const realDirPath = await isContainedWithinRoot(dirPath, allowedRootReal)
		if (!realDirPath) {
			return []
		}

		const entries = await fs.readdir(realDirPath, {
			withFileTypes: true,
			recursive: true,
		})

		// Track visited realpaths to prevent cyclic symlink fan-out and duplicate reads.
		const visited = new Set<string>([realDirPath])
		// Process all entries - regular files and symlinks that might point to files
		// Store both original path (for sorting) and resolved path (for reading)
		const fileInfo: Array<{ originalPath: string; resolvedPath: string }> = []
		// Collect promises for the initial resolution calls
		const initialPromises: Promise<void>[] = []

		for (const entry of entries) {
			initialPromises.push(resolveDirectoryEntry(entry, realDirPath, fileInfo, 0, allowedRootReal, visited))
		}

		// Wait for all asynchronous operations (including recursive ones) to complete
		await Promise.all(initialPromises)

		const fileContents = await Promise.all(
			fileInfo.map(async ({ originalPath, resolvedPath }) => {
				try {
					// Double-check containment and file type
					const realPath = await isContainedWithinRoot(resolvedPath, allowedRootReal)
					if (!realPath) {
						return null
					}
					const stats = await fs.stat(realPath)
					if (stats.isFile()) {
						// Filter out cache files and system files that shouldn't be in rules
						if (!shouldIncludeRuleFile(realPath)) {
							return null
						}
						const content = await safeReadFile(realPath)
						// Use resolvedPath for display to maintain existing behavior
						return { filename: resolvedPath, content, sortKey: originalPath }
					}
					return null
				} catch (err) {
					return null
				}
			}),
		)

		// Filter out null values (directories, failed reads, or excluded files)
		const filteredFiles = fileContents.filter(
			(item): item is { filename: string; content: string; sortKey: string } => item !== null,
		)

		// Sort files alphabetically by the original filename (case-insensitive) to ensure consistent order
		// For symlinks, this will use the symlink name, not the target name.
		//
		// Byte stability (WS-F): two details matter for the prompt's bytes.
		// 1. `localeCompare` without an explicit locale sorts by the runtime's
		//    locale, so the same rule files could be ordered differently on two
		//    machines. The locale is pinned to "en" instead.
		// 2. Files that share a basename across subdirectories used to compare
		//    equal, which left their relative order equal to `fs.readdir` order
		//    (filesystem-dependent, and not stable across a rescan). The full
		//    path is the tie-breaker so the comparator is a total order.
		const sorted = filteredFiles
			.sort((a, b) => {
				const filenameA = path.basename(a.sortKey).toLowerCase()
				const filenameB = path.basename(b.sortKey).toLowerCase()
				const byName = filenameA.localeCompare(filenameB, "en")
				if (byName !== 0) return byName
				if (a.sortKey === b.sortKey) return 0
				return a.sortKey < b.sortKey ? -1 : 1
			})
			.map(({ filename, content }) => ({ filename, content }))

		const capped: Array<{ filename: string; content: string }> = []
		for (const file of sorted) {
			if (remainingBytes.value <= 0) {
				break
			}
			const byteLen = Buffer.byteLength(file.content, "utf-8")
			if (byteLen <= remainingBytes.value) {
				remainingBytes.value -= byteLen
				capped.push(file)
			} else {
				const truncated = capUtf8Bytes(file.content, remainingBytes.value).trim()
				remainingBytes.value = 0
				if (truncated) {
					capped.push({ filename: file.filename, content: truncated })
				}
				break
			}
		}
		return capped
	} catch (err) {
		return []
	}
}

/**
 * Format content from multiple files with filenames as headers
 * @param files - Array of files with filename (absolute path) and content
 * @param cwd - Current working directory for computing relative paths
 */
function formatDirectoryContent(files: Array<{ filename: string; content: string }>, cwd: string): string {
	if (files.length === 0) return ""

	return files
		.map((file) => {
			// Compute relative path for display
			const displayPath = path.relative(cwd, file.filename)
			return `# Rules from ${displayPath}:\n${file.content}`
		})
		.join("\n\n")
}

/**
 * Load rule files from global, project-local, and optionally subfolder directories
 * Rules are loaded in order: global first, then project-local, then subfolders (alphabetically)
 *
 * @param cwd - Current working directory (project root)
 * @param enableSubfolderRules - Whether to include rules from subdirectories (default: false)
 */
export async function loadRuleFiles(
	cwd: string,
	enableSubfolderRules: boolean = false,
	remainingBytes: { value: number } = { value: MAX_TOTAL_RULES_BYTES },
): Promise<string> {
	const rules: string[] = []
	// Subfolder .roo directories are included only when enableSubfolderRules is true.
	const rulesDirectories = await RooDirectoryResolver.list(cwd, {
		kind: "rules",
		includeSubfolders: enableSubfolderRules,
	})
	const globalRooDir = getGlobalRooDirectory()

	// Check for .roo/rules/ directories in order (global, project-local, and optionally subfolders)
	for (const { path: rulesDir, source } of rulesDirectories) {
		if (await directoryExists(rulesDir)) {
			const allowedRoot =
				source === "global" && isPathWithinRoot(path.resolve(rulesDir), path.resolve(globalRooDir))
					? globalRooDir
					: cwd
			const files = await readTextFilesFromDirectory(rulesDir, allowedRoot, remainingBytes)
			if (files.length > 0) {
				const content = formatDirectoryContent(files, cwd)
				rules.push(content)
			}
		}
	}

	// If we found rules in .roo/rules/ directories, return them
	if (rules.length > 0) {
		return "\n# Rules from .roo directories:\n\n" + rules.join("\n\n")
	}

	// Fall back to existing behavior for legacy .roorules/.clinerules files
	const realCwd = await resolveAllowedRoot(cwd)
	const ruleFiles = [".roorules", ".clinerules"]

	for (const file of ruleFiles) {
		const content = await safeReadContainedFile(path.join(cwd, file), realCwd)
		if (content) {
			const capped = capUtf8Bytes(content, remainingBytes.value)
			remainingBytes.value -= Buffer.byteLength(capped, "utf-8")
			return `\n# Rules from ${file}:\n${capped}\n`
		}
	}

	return ""
}

/**
 * Read content from an agent rules file (AGENTS.md, AGENT.md, etc.)
 * Handles symlink resolution while enforcing realpath containment within `allowedRoot`.
 *
 * @param filePath - Full path to the agent rules file
 * @param allowedRoot - Allowed root directory (workspace `cwd`)
 * @returns File content or empty string if file doesn't exist or escapes `allowedRoot`
 */
async function readAgentRulesFile(filePath: string, allowedRoot: string): Promise<string> {
	const allowedRootReal = await resolveAllowedRoot(allowedRoot)
	if (!allowedRootReal) {
		return ""
	}
	let resolvedPath = filePath

	// Check if file exists and handle symlinks
	try {
		const stats = await fs.lstat(filePath)
		if (stats.isSymbolicLink()) {
			// Create a temporary fileInfo array to use with resolveSymLink
			const fileInfo: Array<{
				originalPath: string
				resolvedPath: string
			}> = []

			// Use the existing resolveSymLink function to enforce containment and avoid cycles
			await resolveSymLink(filePath, fileInfo, 0, allowedRootReal, new Set<string>())

			if (fileInfo.length === 0) {
				return ""
			}
			resolvedPath = fileInfo[0].resolvedPath
		}
	} catch (err) {
		// If lstat fails (file doesn't exist), return empty
		return ""
	}

	// Enforce containment and read the content from the resolved path
	return safeReadContainedFile(resolvedPath, allowedRootReal)
}

/**
 * Load AGENTS.md or AGENT.md file from a specific directory
 * Checks for both AGENTS.md (standard) and AGENT.md (alternative) for compatibility
 * Also loads AGENTS.local.md for personal overrides (not checked in to version control)
 * AGENTS.local.md can be loaded even if AGENTS.md doesn't exist
 *
 * @param directory - Directory to check for AGENTS.md
 * @param showPath - Whether to include the directory path in the header
 * @param cwd - Current working directory for computing relative paths and enforcing containment
 */
async function loadAgentRulesFileFromDirectory(
	directory: string,
	showPath: boolean = false,
	cwd?: string,
	remainingBytes: { value: number } = { value: MAX_TOTAL_RULES_BYTES },
): Promise<string> {
	// Try both filenames - AGENTS.md (standard) first, then AGENT.md (alternative)
	const filenames = ["AGENTS.md", "AGENT.md"]
	const results: string[] = []
	const allowedRoot = cwd ?? directory
	const displayPath = cwd ? path.relative(cwd, directory) : directory

	for (const filename of filenames) {
		if (remainingBytes.value <= 0) {
			break
		}
		try {
			const agentPath = path.join(directory, filename)
			const content = await readAgentRulesFile(agentPath, allowedRoot)

			if (content) {
				const capped = capUtf8Bytes(content, remainingBytes.value).trim()
				remainingBytes.value -= Buffer.byteLength(capped, "utf-8")
				if (capped) {
					// Compute relative path for display if cwd is provided
					const header = showPath
						? `# Agent Rules Standard (${filename}) from ${displayPath}:`
						: `# Agent Rules Standard (${filename}):`
					results.push(`${header}\n${capped}`)
				}

				// Found a standard file, don't check alternative
				break
			}
		} catch (err) {
			// Silently ignore errors - agent rules files are optional
		}
	}

	// Always try to load AGENTS.local.md for personal overrides (even if AGENTS.md doesn't exist)
	if (remainingBytes.value > 0) {
		try {
			const localFilename = "AGENTS.local.md"
			const localPath = path.join(directory, localFilename)
			const localContent = await readAgentRulesFile(localPath, allowedRoot)

			if (localContent) {
				const capped = capUtf8Bytes(localContent, remainingBytes.value).trim()
				remainingBytes.value -= Buffer.byteLength(capped, "utf-8")
				if (capped) {
					const localHeader = showPath
						? `# Agent Rules Local (${localFilename}) from ${displayPath}:`
						: `# Agent Rules Local (${localFilename}):`
					results.push(`${localHeader}\n${capped}`)
				}
			}
		} catch (err) {
			// Silently ignore errors - local agent rules file is optional
		}
	}

	return results.join("\n\n")
}

/**
 * Load all AGENTS.md files from project root and optionally subdirectories with .roo folders
 * Returns combined content with clear path headers for each file
 *
 * @param cwd - Current working directory (project root)
 * @param enableSubfolderRules - Whether to include AGENTS.md from subdirectories (default: false)
 * @returns Combined AGENTS.md content from all locations
 */
async function loadAllAgentRulesFiles(
	cwd: string,
	enableSubfolderRules: boolean = false,
	remainingBytes: { value: number } = { value: MAX_TOTAL_RULES_BYTES },
): Promise<string> {
	const agentRules: string[] = []

	// When subfolder rules are disabled, only load from root
	if (!enableSubfolderRules) {
		const content = await loadAgentRulesFileFromDirectory(cwd, false, cwd, remainingBytes)
		if (content && content.trim()) {
			agentRules.push(content.trim())
		}
		return agentRules.join("\n\n")
	}

	// When enabled, load from root and all subdirectories with .roo folders
	const directories = await RooDirectoryResolver.list(cwd, { kind: "agent-rules", includeSubfolders: true })

	for (const { path: directory } of directories) {
		if (remainingBytes.value <= 0) {
			break
		}
		// Show path for all directories except the root
		const showPath = directory !== cwd
		const content = await loadAgentRulesFileFromDirectory(directory, showPath, cwd, remainingBytes)
		if (content && content.trim()) {
			agentRules.push(content.trim())
		}
	}

	return agentRules.join("\n\n")
}

export async function addCustomInstructions(
	modeCustomInstructions: string,
	globalCustomInstructions: string,
	cwd: string,
	mode: string,
	options: {
		language?: string
		rooIgnoreInstructions?: string
		settings?: SystemPromptSettings
	} = {},
): Promise<string> {
	const sections = []
	const remainingBytes = { value: MAX_TOTAL_RULES_BYTES }

	const enableSubfolderRules = options.settings?.enableSubfolderRules ?? SETTINGS_DEFAULTS.enableSubfolderRules

	// Load mode-specific rules if mode is provided
	let modeRuleContent = ""
	let usedRuleFile = ""

	if (mode) {
		const modeRules: string[] = []
		// The directory list is cached per workspace; the rules-<mode> names are
		// derived from it for THIS build's mode, so a mode switch is always honoured.
		const modeRulesDirectories = await RooDirectoryResolver.list(cwd, {
			kind: "rules",
			mode,
			includeSubfolders: enableSubfolderRules,
		})
		const globalRooDir = getGlobalRooDirectory()

		// Check for .roo/rules-${mode}/ directories in order (global, project-local, and optionally subfolders)
		for (const { path: modeRulesDir, source } of modeRulesDirectories) {
			if (await directoryExists(modeRulesDir)) {
				const allowedRoot =
					source === "global" && isPathWithinRoot(path.resolve(modeRulesDir), path.resolve(globalRooDir))
						? globalRooDir
						: cwd
				const files = await readTextFilesFromDirectory(modeRulesDir, allowedRoot, remainingBytes)
				if (files.length > 0) {
					const content = formatDirectoryContent(files, cwd)
					modeRules.push(content)
				}
			}
		}

		// If we found mode-specific rules in .roo/rules-${mode}/ directories, use them
		if (modeRules.length > 0) {
			modeRuleContent = "\n" + modeRules.join("\n\n")
			usedRuleFile = `rules-${mode} directories`
		} else {
			// Fall back to existing behavior for legacy files
			const realCwd = await resolveAllowedRoot(cwd)
			const rooModeRuleFile = `.roorules-${mode}`
			modeRuleContent = await safeReadContainedFile(path.join(cwd, rooModeRuleFile), realCwd)
			if (modeRuleContent) {
				modeRuleContent = capUtf8Bytes(modeRuleContent, remainingBytes.value)
				remainingBytes.value -= Buffer.byteLength(modeRuleContent, "utf-8")
				usedRuleFile = rooModeRuleFile
			} else {
				const clineModeRuleFile = `.clinerules-${mode}`
				modeRuleContent = await safeReadContainedFile(path.join(cwd, clineModeRuleFile), realCwd)
				if (modeRuleContent) {
					modeRuleContent = capUtf8Bytes(modeRuleContent, remainingBytes.value)
					remainingBytes.value -= Buffer.byteLength(modeRuleContent, "utf-8")
					usedRuleFile = clineModeRuleFile
				}
			}
		}
	}

	// Add language preference if provided.
	//
	// The conversation wins over the configured language. The old wording ("you should ALWAYS
	// speak and think in <language>") pinned every reply to the settings value, so a user
	// writing in Polish to an English-configured install kept getting English answers, and the
	// only escape hatch it offered was custom instructions, not the language of the chat.
	// The configured language now serves as the fallback for messages that carry no language
	// signal at all (a bare path, a stack trace, a diff).
	//
	// Keep this section unconditional: it is what keeps the USER'S CUSTOM INSTRUCTIONS block
	// rendering for every task, which the prompt prefix depends on. See the guard test in
	// `__tests__/prefix-stability.spec.ts`.
	if (options.language) {
		const languageName = isLanguage(options.language) ? LANGUAGES[options.language] : options.language
		sections.push(
			`Language Preference:\nWrite your replies in the language the user writes to you in. If the user's language is unclear (for example the message contains only code, a log or a file path), write in the "${languageName}" (${options.language}) language. If the user asks you for a specific language, follow that request instead of both rules above.`,
		)
	}

	// Add global instructions first
	if (typeof globalCustomInstructions === "string" && globalCustomInstructions.trim()) {
		sections.push(`Global Instructions:\n${globalCustomInstructions.trim()}`)
	}

	// Add mode-specific instructions after
	if (typeof modeCustomInstructions === "string" && modeCustomInstructions.trim()) {
		sections.push(`Mode-specific Instructions:\n${modeCustomInstructions.trim()}`)
	}

	// Add rules - include both mode-specific and generic rules if they exist
	const rules = []

	// Add mode-specific rules first if they exist
	if (modeRuleContent && modeRuleContent.trim()) {
		rules.push(`# Rules from ${usedRuleFile}:\n${modeRuleContent}`)
	}

	if (options.rooIgnoreInstructions) {
		rules.push(options.rooIgnoreInstructions)
	}

	// Add AGENTS.md content if enabled (default: true)
	// Load from root and optionally subdirectories with .roo folders based on enableSubfolderRules setting
	if (options.settings?.useAgentRules !== false) {
		const agentRulesContent = await loadAllAgentRulesFiles(cwd, enableSubfolderRules, remainingBytes)
		if (agentRulesContent && agentRulesContent.trim()) {
			rules.push(agentRulesContent.trim())
		}
	}

	// Add generic rules
	const genericRuleContent = await loadRuleFiles(cwd, enableSubfolderRules, remainingBytes)
	if (genericRuleContent && genericRuleContent.trim()) {
		rules.push(genericRuleContent.trim())
	}

	if (rules.length > 0) {
		sections.push(`Rules:\n\n${rules.join("\n\n")}`)
	}

	const joinedSections = sections.join("\n\n")

	return joinedSections
		? `
====

USER'S CUSTOM INSTRUCTIONS

The following additional instructions are provided by the user, and should be followed to the best of your ability.

${joinedSections}
`
		: ""
}

/**
 * Check if a file should be included in rule compilation.
 * Excludes cache files and system files that shouldn't be processed as rules.
 */
function shouldIncludeRuleFile(filename: string): boolean {
	const basename = path.basename(filename)

	const cachePatterns = [
		"*.DS_Store",
		"*.bak",
		"*.cache",
		"*.crdownload",
		"*.db",
		"*.dmp",
		"*.dump",
		"*.eslintcache",
		"*.lock",
		"*.log",
		"*.old",
		"*.part",
		"*.partial",
		"*.pyc",
		"*.pyo",
		"*.stackdump",
		"*.swo",
		"*.swp",
		"*.temp",
		"*.tmp",
		"Thumbs.db",
	]

	return !cachePatterns.some((pattern) => {
		if (pattern.startsWith("*.")) {
			const extension = pattern.slice(1)
			return basename.endsWith(extension)
		} else {
			return basename === pattern
		}
	})
}
