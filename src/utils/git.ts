import * as vscode from "vscode"
import * as path from "path"
import { constants as fsConstants, promises as fs } from "fs"
import { execFile } from "child_process"
import { promisify } from "util"

import type { GitRepositoryInfo, GitCommit } from "@tumble-code/types"

import { truncateOutput } from "../integrations/misc/extract-text"
import { logger } from "./logging"

const execFileAsync = promisify(execFile)

/**
 * Runs git with an argument list, never through a shell: a search text or a
 * hash from the webview is one argument, whatever quotes, `$(...)` or
 * backticks it holds.
 */
function git(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync("git", args, { cwd, maxBuffer: 16 * 1024 * 1024 })
}

/** A full or abbreviated commit hash, the only thing getCommitInfo shows. */
const COMMIT_HASH = /^[0-9a-f]{4,40}$/i
/** A full SHA-1 (40 hex) or SHA-256 (64 hex) commit hash read directly from .git refs. */
const FULL_COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const MAX_GIT_BRANCH_LENGTH = 255
const MAX_HEAD_FILE_BYTES = 4 * 1024
const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i)
		if (code <= 0x1f || code === 0x7f) {
			return true
		}
	}
	return false
}

/**
 * Ensures `refPath` (e.g. `refs/heads/main`) stays inside `baseDir` without
 * traversal segments, backslashes, or control characters.
 */
function resolveSafeRefPath(baseDir: string, refPath: string): string | undefined {
	if (!refPath || refPath.startsWith("/") || refPath.includes("\\") || hasControlChar(refPath)) {
		return undefined
	}
	const segments = refPath.split("/")
	if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
		return undefined
	}
	const resolvedBase = path.resolve(baseDir)
	const resolvedTarget = path.resolve(resolvedBase, ...segments)
	if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
		return undefined
	}
	return resolvedTarget
}

/**
 * Reads a regular file strictly inside `baseDir` without following symlinks
 * and without reading more than `maxBytes`. Rejects symlinks, FIFOs,
 * directories, escapes via realpath, and oversized files.
 */
async function readBoundedRegularFile(baseDir: string, relPath: string, maxBytes: number): Promise<string | undefined> {
	const candidate = resolveSafeRefPath(baseDir, relPath)
	if (!candidate) {
		return undefined
	}
	let lstat
	try {
		lstat = await fs.lstat(candidate)
	} catch {
		return undefined
	}
	if (!lstat.isFile() || lstat.size > maxBytes) {
		return undefined
	}
	try {
		const [realBase, realTarget] = await Promise.all([fs.realpath(baseDir), fs.realpath(candidate)])
		if (!realTarget.startsWith(realBase + path.sep)) {
			return undefined
		}
	} catch {
		return undefined
	}
	const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
	let handle: fs.FileHandle | undefined
	try {
		handle = await fs.open(candidate, openFlags)
		const fstat = await handle.stat()
		if (!fstat.isFile() || fstat.size > maxBytes) {
			return undefined
		}
		const buf = Buffer.allocUnsafe(maxBytes + 1)
		let total = 0
		while (total <= maxBytes) {
			const { bytesRead } = await handle.read(buf, total, buf.length - total, total)
			if (bytesRead === 0) {
				break
			}
			total += bytesRead
		}
		if (total > maxBytes) {
			return undefined
		}
		return buf.toString("utf8", 0, total)
	} catch {
		return undefined
	} finally {
		await handle?.close().catch(() => undefined)
	}
}

async function readRefCommit(refName: string, gitDir: string, commonDir: string): Promise<string | undefined> {
	const candidateDirs = commonDir === gitDir ? [gitDir] : [gitDir, commonDir]
	for (const dir of candidateDirs) {
		const raw = await readBoundedRegularFile(dir, refName, MAX_HEAD_FILE_BYTES)
		if (raw !== undefined) {
			const content = raw.trim()
			if (FULL_COMMIT_HASH.test(content)) {
				return content.toLowerCase()
			}
		}
	}

	// Fall back to packed-refs (stored in commonDir for linked worktrees).
	const packedDirs = commonDir === gitDir ? [gitDir] : [commonDir, gitDir]
	for (const dir of packedDirs) {
		const packed = await readBoundedRegularFile(dir, "packed-refs", MAX_PACKED_REFS_BYTES)
		if (packed === undefined) {
			continue
		}
		for (const line of packed.split(/\r?\n/)) {
			if (!line || line.startsWith("#") || line.startsWith("^")) {
				continue
			}
			const spaceIdx = line.indexOf(" ")
			if (spaceIdx === -1) {
				continue
			}
			const sha = line.slice(0, spaceIdx).trim()
			const name = line.slice(spaceIdx + 1).trim()
			if (name === refName && FULL_COMMIT_HASH.test(sha)) {
				return sha.toLowerCase()
			}
		}
	}

	return undefined
}

/**
 * Reads the currently checked-out git branch and commit SHA directly from the
 * workspace's `.git` directory (or worktree/submodule `.git` gitdir file)
 * without spawning git or touching a shell.
 *
 * Unlike `getGitRepositoryInfo().defaultBranch`, this never reads
 * `[branch "..."]` from `.git/config`: it inspects `HEAD` strictly.
 *
 * - Attached branch: `{ gitBranch, gitCommit }` (`gitCommit` omitted if unborn)
 * - Detached HEAD: `{ gitCommit }` (`gitBranch` is `undefined`)
 * - Missing `.git` or malformed `HEAD`: `{}`
 */
export async function getCurrentGitBranchAndCommit(
	workspaceRoot: string,
): Promise<{ gitBranch?: string; gitCommit?: string }> {
	try {
		if (!workspaceRoot) {
			return {}
		}
		const directories = await resolveGitDirectories(workspaceRoot)
		if (!directories) {
			return {}
		}
		const { gitDir, commonDir } = directories

		const rawHead = await readBoundedRegularFile(gitDir, "HEAD", MAX_HEAD_FILE_BYTES)
		if (rawHead === undefined) {
			return {}
		}
		const headContent = rawHead.trim()
		if (!headContent) {
			return {}
		}

		// Detached HEAD: raw commit SHA.
		if (FULL_COMMIT_HASH.test(headContent)) {
			return { gitCommit: headContent.toLowerCase() }
		}

		// Symbolic ref: "ref: refs/..."
		const refMatch = headContent.match(/^ref:\s*(refs\/[^\s]+)$/)
		if (!refMatch || !refMatch[1]) {
			return {}
		}
		const refName = refMatch[1]
		if (hasControlChar(refName) || !resolveSafeRefPath(gitDir, refName)) {
			return {}
		}

		const result: { gitBranch?: string; gitCommit?: string } = {}
		if (refName.startsWith("refs/heads/")) {
			const branch = refName.slice("refs/heads/".length).trim()
			if (branch && branch.length <= MAX_GIT_BRANCH_LENGTH) {
				result.gitBranch = branch
			}
		}

		const commit = await readRefCommit(refName, gitDir, commonDir)
		if (commit) {
			result.gitCommit = commit
		}

		return result
	} catch {
		return {}
	}
}

const GIT_OUTPUT_LINE_LIMIT = 500

const GIT_POINTER_MAX_BYTES = 4096

const SENSITIVE_GIT_QUERY_PARAMS = new Set(["token", "private_token", "access_token", "api_key", "key", "password"])

/**
 * The git directory of a checkout and the common directory that holds the shared config.
 * In a linked worktree (and a submodule) `.git` is a file `gitdir: <path>`; a worktree's
 * git directory then names the main repository's in its `commondir` file.
 */
async function resolveGitDirectories(
	workspaceRoot: string,
): Promise<{ gitDir: string; commonDir: string } | undefined> {
	const dotGit = path.join(workspaceRoot, ".git")
	let stat
	try {
		stat = await fs.lstat(dotGit)
	} catch {
		return undefined
	}
	if (stat.isDirectory()) {
		return { gitDir: dotGit, commonDir: dotGit }
	}
	if (!stat.isFile() || stat.size > GIT_POINTER_MAX_BYTES) {
		return undefined
	}

	const pointer = (await fs.readFile(dotGit, "utf8")).match(/^gitdir:\s*(.+?)\s*$/m)
	if (!pointer) {
		return undefined
	}
	const gitDir = path.resolve(workspaceRoot, pointer[1])
	const commonDirPath = path.join(gitDir, "commondir")
	try {
		const commonStat = await fs.lstat(commonDirPath)
		if (!commonStat.isFile() || commonStat.size > GIT_POINTER_MAX_BYTES) {
			return { gitDir, commonDir: gitDir }
		}
		const commonDir = (await fs.readFile(commonDirPath, "utf8")).trim()
		return { gitDir, commonDir: path.resolve(gitDir, commonDir) }
	} catch {
		// A submodule has no commondir: its git directory holds its own config.
		return { gitDir, commonDir: gitDir }
	}
}

/**
 * Extracts git repository information from the workspace's git directory. A linked worktree
 * reports the remote of its main checkout and the branch it has checked out.
 * @param workspaceRoot The root path of the workspace
 * @returns Git repository information or empty object if not a git repository
 */
export async function getGitRepositoryInfo(workspaceRoot: string): Promise<GitRepositoryInfo> {
	try {
		const directories = await resolveGitDirectories(workspaceRoot)
		if (!directories) {
			return {}
		}
		const { gitDir, commonDir } = directories

		const gitInfo: GitRepositoryInfo = {}

		// Try to read git config file
		try {
			const configPath = path.join(commonDir, "config")
			const configContent = await fs.readFile(configPath, "utf8")

			// Very simple approach - just find any URL line
			const urlMatch = configContent.match(/url\s*=\s*(.+?)(?:\r?\n|$)/m)

			if (urlMatch && urlMatch[1]) {
				const url = urlMatch[1].trim()
				// Sanitize the URL and convert to HTTPS format for telemetry
				gitInfo.repositoryUrl = convertGitUrlToHttps(sanitizeGitUrl(url))
				const repositoryName = extractRepositoryName(url)
				if (repositoryName) {
					gitInfo.repositoryName = repositoryName
				}
			}

			// Extract default branch (if available)
			const branchMatch = configContent.match(/\[branch "([^"]+)"\]/i)
			if (branchMatch && branchMatch[1]) {
				gitInfo.defaultBranch = branchMatch[1]
			}
		} catch (error) {
			// Ignore config reading errors
		}

		// Try to read HEAD file to get current branch
		if (!gitInfo.defaultBranch) {
			try {
				const headPath = path.join(gitDir, "HEAD")
				const headContent = await fs.readFile(headPath, "utf8")
				const branchMatch = headContent.match(/ref: refs\/heads\/(.+)/)
				if (branchMatch && branchMatch[1]) {
					gitInfo.defaultBranch = branchMatch[1].trim()
				}
			} catch (error) {
				// Ignore HEAD reading errors
			}
		}

		return gitInfo
	} catch (error) {
		// Return empty object on any error
		return {}
	}
}

/**
 * Converts a git URL to HTTPS format
 * @param url The git URL to convert
 * @returns The URL in HTTPS format, or the original URL if conversion is not possible
 */
export function convertGitUrlToHttps(url: string): string {
	// Already HTTPS, just return it
	if (url.startsWith("https://")) {
		return url
	}

	// Handle SSH format: git@github.com:user/repo.git -> https://github.com/user/repo.git
	if (url.startsWith("git@")) {
		const match = url.match(/git@([^:]+):(.+)/)
		if (match && match.length === 3) {
			const [, host, path] = match
			return `https://${host}/${path}`
		}
	}

	// Handle SSH with protocol: ssh://git@github.com/user/repo.git -> https://github.com/user/repo.git
	if (url.startsWith("ssh://")) {
		const match = url.match(/ssh:\/\/(?:git@)?([^/]+)\/(.+)/)
		if (match && match.length === 3) {
			const [, host, path] = match
			return `https://${host}/${path}`
		}
	}

	// Return original URL if we can't convert it
	return url
}

/**
 * Sanitizes a git URL to remove sensitive information like tokens
 * @param url The original git URL
 * @returns Sanitized URL
 */
export function sanitizeGitUrl(url: string): string {
	try {
		const lower = url.toLowerCase()
		if (lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("ssh://")) {
			const urlObj = new URL(url)
			urlObj.username = ""
			urlObj.password = ""
			for (const key of [...urlObj.searchParams.keys()]) {
				if (SENSITIVE_GIT_QUERY_PARAMS.has(key.toLowerCase())) {
					urlObj.searchParams.delete(key)
				}
			}
			return urlObj.toString()
		}

		// For SCP-style SSH URLs, return as-is (they don't contain sensitive tokens)
		if (lower.startsWith("git@")) {
			return url
		}

		// For other formats, return as-is but remove any potential tokens
		return url.replace(/:[a-f0-9]{40,}@/gi, "@")
	} catch {
		// If URL parsing fails, return original (might be SSH format)
		return url
	}
}

/**
 * Extracts repository name from a git URL
 * @param url The git URL
 * @returns Repository name or undefined
 */
export function extractRepositoryName(url: string): string {
	// Handle different URL formats
	const patterns = [
		// HTTPS: https://github.com/user/repo.git -> user/repo
		/https:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\.git)?$/,
		// SSH: git@github.com:user/repo.git -> user/repo
		/git@[^:]+:([^/]+\/[^/]+?)(?:\.git)?$/,
		// SSH with user: ssh://git@github.com/user/repo.git -> user/repo
		/ssh:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\.git)?$/,
	]

	for (const pattern of patterns) {
		const match = url.match(pattern)
		if (match && match[1]) {
			return match[1].replace(/\.git$/, "")
		}
	}

	return ""
}

/**
 * Gets git repository information for the current VSCode workspace
 * @returns Git repository information or empty object if not available
 */
export async function getWorkspaceGitInfo(): Promise<GitRepositoryInfo> {
	const workspaceFolders = vscode.workspace.workspaceFolders
	if (!workspaceFolders || workspaceFolders.length === 0) {
		return {}
	}

	// Use the first workspace folder.
	const workspaceRoot = workspaceFolders[0].uri.fsPath
	return getGitRepositoryInfo(workspaceRoot)
}

async function checkGitRepo(cwd: string): Promise<boolean> {
	try {
		await git(["rev-parse", "--git-dir"], cwd)
		return true
	} catch (error) {
		return false
	}
}

/**
 * Checks if Git is installed on the system by attempting to run git --version
 * @returns {Promise<boolean>} True if Git is installed and accessible, false otherwise
 * @example
 * const isGitInstalled = await checkGitInstalled();
 * if (!isGitInstalled) {
 *   console.log("Git is not installed");
 * }
 */
export async function checkGitInstalled(): Promise<boolean> {
	try {
		await git(["--version"])
		return true
	} catch (error) {
		return false
	}
}

export async function searchCommits(query: string, cwd: string): Promise<GitCommit[]> {
	try {
		const isInstalled = await checkGitInstalled()
		if (!isInstalled) {
			logger.error("Git is not installed")
			return []
		}

		const isRepo = await checkGitRepo(cwd)
		if (!isRepo) {
			logger.error("Not a git repository")
			return []
		}

		// Search commits by hash or message, limiting to 10 results
		const logArgs = ["log", "-n", "10", "--format=%H%n%h%n%s%n%an%n%ad", "--date=short"]
		const { stdout } = await git([...logArgs, `--grep=${query}`, "--regexp-ignore-case"], cwd)

		let output = stdout
		if (!output.trim() && /^[a-f0-9]+$/i.test(query)) {
			// If no results from grep search and query looks like a hash, try searching by hash
			const { stdout: hashStdout } = await git([...logArgs, "--author-date-order", query], cwd).catch(() => ({
				stdout: "",
			}))

			if (!hashStdout.trim()) {
				return []
			}

			output = hashStdout
		}

		if (!output.trim()) {
			return []
		}

		const commits: GitCommit[] = []
		const lines = output
			.trim()
			.split("\n")
			.filter((line) => line !== "--")

		for (let i = 0; i < lines.length; i += 5) {
			commits.push({
				hash: lines[i],
				shortHash: lines[i + 1],
				subject: lines[i + 2],
				author: lines[i + 3],
				date: lines[i + 4],
			})
		}

		return commits
	} catch (error) {
		logger.error("Error searching commits:", error)
		return []
	}
}

export async function getCommitInfo(hash: string, cwd: string): Promise<string> {
	try {
		const isInstalled = await checkGitInstalled()
		if (!isInstalled) {
			return "Git is not installed"
		}

		const isRepo = await checkGitRepo(cwd)
		if (!isRepo) {
			return "Not a git repository"
		}

		if (!COMMIT_HASH.test(hash)) {
			return `Failed to get commit info: "${hash}" is not a commit hash`
		}

		// Get commit info, stats, and diff separately
		const { stdout: info } = await git(["show", "--format=%H%n%h%n%s%n%an%n%ad%n%b", "--no-patch", hash], cwd)
		const [fullHash, shortHash, subject, author, date, body] = info.trim().split("\n")

		const { stdout: stats } = await git(["show", "--stat", "--format=", hash], cwd)

		const { stdout: diff } = await git(["show", "--format=", hash], cwd)

		const summary = [
			`Commit: ${shortHash} (${fullHash})`,
			`Author: ${author}`,
			`Date: ${date}`,
			`\nMessage: ${subject}`,
			body ? `\nDescription:\n${body}` : "",
			"\nFiles Changed:",
			stats.trim(),
			"\nFull Changes:",
		].join("\n")

		const output = summary + "\n\n" + diff.trim()
		return truncateOutput(output, GIT_OUTPUT_LINE_LIMIT)
	} catch (error) {
		logger.error("Error getting commit info:", error)
		return `Failed to get commit info: ${error instanceof Error ? error.message : String(error)}`
	}
}

export async function getWorkingState(cwd: string): Promise<string> {
	try {
		const isInstalled = await checkGitInstalled()
		if (!isInstalled) {
			return "Git is not installed"
		}

		const isRepo = await checkGitRepo(cwd)
		if (!isRepo) {
			return "Not a git repository"
		}

		// Get status of working directory
		const { stdout: status } = await git(["status", "--short"], cwd)
		if (!status.trim()) {
			return "No changes in working directory"
		}

		// Get all changes (both staged and unstaged) compared to HEAD
		const { stdout: diff } = await git(["diff", "HEAD"], cwd)
		const lineLimit = GIT_OUTPUT_LINE_LIMIT
		const output = `Working directory changes:\n\n${status}\n\n${diff}`.trim()
		return truncateOutput(output, lineLimit)
	} catch (error) {
		logger.error("Error getting working state:", error)
		return `Failed to get working state: ${error instanceof Error ? error.message : String(error)}`
	}
}

/**
 * Gets git status output with configurable file limit
 * @param cwd The working directory to check git status in
 * @param maxFiles Maximum number of file entries to include (0 = disabled)
 * @returns Git status string or null if not a git repository
 */
export async function getGitStatus(cwd: string, maxFiles: number = 20): Promise<string | null> {
	try {
		const isInstalled = await checkGitInstalled()
		if (!isInstalled) {
			return null
		}

		const isRepo = await checkGitRepo(cwd)
		if (!isRepo) {
			return null
		}

		// Use porcelain v1 format with branch info
		const { stdout } = await git(["status", "--porcelain=v1", "--branch"], cwd)

		if (!stdout.trim()) {
			return null
		}

		const lines = stdout.trim().split("\n")

		// First line is always branch info (e.g., "## main...origin/main")
		const branchLine = lines[0]
		const fileLines = lines.slice(1)

		// Build output with branch info and limited file entries
		const output: string[] = [branchLine]

		if (maxFiles > 0 && fileLines.length > 0) {
			const filesToShow = fileLines.slice(0, maxFiles)
			output.push(...filesToShow)

			// Add truncation notice if needed
			if (fileLines.length > maxFiles) {
				output.push(`... ${fileLines.length - maxFiles} more files`)
			}
		}

		return output.join("\n")
	} catch (error) {
		logger.error("Error getting git status:", error)
		return null
	}
}
