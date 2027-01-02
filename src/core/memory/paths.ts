import { createHash } from "crypto"
import { readFileSync } from "fs"
import fs from "fs/promises"
import * as path from "path"
import { homedir } from "os"

import { claudeConfigDir, claudeProjectCwds, claudeSlug, samePath } from "@tumble-code/agent-interchange"
import { SETTINGS_DEFAULTS } from "@tumble-code/types"

import { logger } from "../../utils/logging"

/**
 * Memory system path resolution.
 *
 * This is a native port of Claude Code's `memdir/paths.ts`, adapted to Roo Code:
 * - Storage root is VS Code's `context.globalStorageUri.fsPath` (set via
 *   {@link initMemoryPaths}) rather than `~/.claude`.
 * - Per-workspace keying uses a sanitized `cwd`, so multi-root workspaces and
 *   worktrees under different cwds get isolated memory dirs.
 * - `autoMemoryDirectory` is a full-path override honoured only from trusted
 *   sources (global/user/policy) — project settings must never redirect memory
 *   writes, or a malicious repo could point the carve-out at `~/.ssh`.
 *
 * The module is initialized once at extension activation via
 * {@link initMemoryPaths}. Call sites that build prompts / validate tool use
 * then call the path functions with the task `cwd`.
 */

const AUTO_MEM_DIRNAME = "memory"
const AUTO_MEM_ENTRYPOINT_NAME = "MEMORY.md"
/** In an isolated project dir: the path of the workspace that owns it. */
const OWNER_FILE = ".workspace"

/**
 * The subset of global settings the memory module cares about. Kept narrow so
 * the module depends on a structural contract, not on `ContextProxy` directly
 * (keeps it unit-testable).
 */
export interface MemoryConfig {
	autoMemoryEnabled?: boolean
	autoMemoryDirectory?: string
	autoDreamEnabled?: boolean
	autoDreamMinHours?: number
	autoDreamMinSessions?: number
	memoryRecallEnabled?: boolean
	autoMemoryShareWithClaudeCode?: boolean
}

interface MemoryPathsState {
	/** Absolute base directory (typically `context.globalStorageUri.fsPath`). */
	globalStoragePath: string
	/** Accessor returning the live memory-related settings. */
	getConfig: () => MemoryConfig
}

let _state: MemoryPathsState | undefined

/** Whether {@link initMemoryPaths} has been called. */
export function isMemoryPathsInitialized(): boolean {
	return _state !== undefined
}

/**
 * Initialize the memory path module. Called once at extension activation.
 *
 * @param globalStoragePath `context.globalStorageUri.fsPath`
 * @param getConfig returns the current memory settings (reads through to
 *   `ContextProxy` / global state in production; a stub in tests).
 */
export function initMemoryPaths(globalStoragePath: string, getConfig: () => MemoryConfig): void {
	_state = { globalStoragePath, getConfig }
}

/** Reset module state — for tests only. */
export function resetMemoryPaths(): void {
	_state = undefined
	getAutoMemPathCache.clear()
	collisionResults.clear()
	projectOwners.clear()
}

function requireState(): MemoryPathsState {
	if (!_state) {
		throw new Error(
			"Memory paths not initialized. Call initMemoryPaths(globalStoragePath, getConfig) at activation.",
		)
	}
	return _state
}

function isEnvTruthy(value: string | undefined): boolean {
	if (value === undefined) return false
	const v = value.trim().toLowerCase()
	return v === "1" || v === "true" || v === "yes"
}

function isEnvDefinedFalsy(value: string | undefined): boolean {
	if (value === undefined) return false
	const v = value.trim().toLowerCase()
	return v === "0" || v === "false" || v === "no"
}

/**
 * Master enable gate. Priority: env override > settings > default ON.
 *
 * `ROO_DISABLE_AUTO_MEMORY=1/true` forces memory OFF; `0/false` forces ON and
 * overrides settings. Mirrors `CLAUDE_CODE_DISABLE_AUTO_MEMORY`.
 */
export function isAutoMemoryEnabled(): boolean {
	const envVal = process.env.ROO_DISABLE_AUTO_MEMORY
	if (isEnvTruthy(envVal)) return false
	if (isEnvDefinedFalsy(envVal)) return true
	const config = _state?.getConfig() ?? {}
	return config.autoMemoryEnabled ?? SETTINGS_DEFAULTS.autoMemoryEnabled
}

/**
 * Base directory under which per-project memory dirs live.
 *
 * `<globalStoragePath>/memory` by default. The trusted-source
 * `autoMemoryDirectory` setting overrides the *base* entirely (it is the
 * caller's responsibility — enforced in `ContextProxy` and the webview message
 * handler — to exclude project-scoped values for this key).
 */
export function getMemoryBaseDir(): string {
	const state = requireState()
	const override = state.getConfig().autoMemoryDirectory
	if (override && override.trim()) {
		// New values are validated on write (ContextProxy); a stored one that no
		// longer validates (e.g. a removed volume) falls back to the default.
		try {
			return validateMemoryPath(override)
		} catch (error) {
			logger.warn(`[memory] ignoring invalid autoMemoryDirectory "${override}": ${error}`)
		}
	}
	return path.join(state.globalStoragePath, "memory")
}

/**
 * Sanitize a cwd into a filesystem-safe directory segment. Non-alphanumerics
 * become `_` so `/home/user/my-project` -> `_home_user_my-project`.
 *
 * (Hyphens are preserved since they're valid in directory names and improve
 * readability.)
 */
export function sanitizeCwd(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9-]/g, "_")
}

// Memoize per-cwd so repeated calls during a task don't recompute.
const getAutoMemPathCache = new Map<string, string>()

/**
 * The per-workspace memory directory, WITH a trailing separator, NFC-normalized.
 * `<memoryBase>/projects/<sanitizedCwd>/memory/` (see {@link isolatedProjectName}).
 *
 * With `autoMemoryShareWithClaudeCode` on, it is Claude Code's directory for the
 * same workspace instead — `<claudeConfigDir>/projects/<claudeSlug(cwd)>/memory/`
 * — so both agents read and write one set of memories. The two layouts differ
 * only in the base and the per-project segment, which is what makes sharing a
 * path substitution rather than a migration.
 */
export function getAutoMemPath(cwd: string): string {
	const segments = memorySegmentsFor(cwd)
	// Keyed by the resolved layout, not just the cwd: toggling the sharing
	// setting (or the directory override) has to take effect without a reload.
	const cacheKey = segments.join("\u0000")
	const cached = getAutoMemPathCache.get(cacheKey)
	if (cached) return cached
	const dir = (path.join(...segments, AUTO_MEM_DIRNAME) + path.sep).normalize("NFC")
	getAutoMemPathCache.set(cacheKey, dir)
	return dir
}

/** `[base, "projects", <per-project segment>]` for the active layout. */
function memorySegmentsFor(cwd: string): [string, string, string] {
	if (sharesMemoryWithClaudeCode(cwd)) {
		return [claudeConfigDir(), "projects", claudeSlug(cwd)]
	}

	const base = getMemoryBaseDir()
	return [base, "projects", isolatedProjectName(base, cwd)]
}

/**
 * The isolated project dir name. {@link sanitizeCwd} is lossy (`a.b`, `a_b`
 * and `a b` give one name), so the dir records the workspace that owns it
 * ({@link ensureMemoryDirExists}) and another workspace with the same name
 * gets `<name>-<hash of its path>`. A dir without the record belongs to the
 * first workspace that claims it, so existing memories stay where they are.
 */
function isolatedProjectName(base: string, cwd: string): string {
	const name = sanitizeCwd(cwd)
	const owner = projectOwner(path.join(base, "projects", name))
	if (owner === undefined || samePath(owner, cwd)) return name
	return `${name}-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}`
}

// An owner never changes once recorded; an unclaimed dir is read again.
const projectOwners = new Map<string, string>()

/**
 * The workspace recorded as the owner of `projectDir`, or undefined when there
 * is no record. Any read failure (ENOENT, EACCES, EIO) is "no recorded owner":
 * path resolution is filesystem-optional, so a broken record must not fail it.
 */
function projectOwner(projectDir: string): string | undefined {
	const cached = projectOwners.get(projectDir)
	if (cached !== undefined) return cached
	try {
		const owner = readFileSync(path.join(projectDir, OWNER_FILE), "utf-8")
		projectOwners.set(projectDir, owner)
		return owner
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e)
		if ((e as NodeJS.ErrnoException).code === "ENOENT") {
			logger.debug(`[memory] no owner record in ${projectDir}: ${message}`)
		} else {
			logger.warn(`[memory] cannot read the owner record in ${projectDir}: ${message}`)
		}
		return undefined
	}
}

/** Whether the memory dir for `cwd` is Claude Code's own directory for that workspace. */
export function sharesMemoryWithClaudeCode(cwd: string): boolean {
	return isSharedWithClaudeCode() && !hasSlugCollision(cwd, path.join(claudeConfigDir(), "projects", claudeSlug(cwd)))
}

/**
 * Sharing is off unless asked for, and an explicit `autoMemoryDirectory` always
 * wins: a user who named a path meant that path.
 */
function isSharedWithClaudeCode(): boolean {
	const config = _state?.getConfig() ?? {}
	if (config.autoMemoryDirectory && config.autoMemoryDirectory.trim()) return false
	return config.autoMemoryShareWithClaudeCode === true
}

/**
 * Claude Code's slug is lossy — `k3s_2025` and `k3s-2025` produce the same
 * directory name — so two workspaces can land on one shared memory dir. We
 * A proven mismatch is never safe to share. Fall back to Tumble's isolated
 * layout and warn once; an absent/unreadable store is not collision evidence.
 */
function hasSlugCollision(cwd: string, projectDir: string): boolean {
	const cacheKey = `${path.resolve(cwd)}\u0000${path.resolve(projectDir)}`
	if (collisionResults.has(cacheKey)) return true

	try {
		const recorded = claudeProjectCwds(projectDir).find(
			(candidate) => path.resolve(candidate) !== path.resolve(cwd),
		)

		if (recorded && path.resolve(recorded) !== path.resolve(cwd)) {
			logger.warn(
				`[memory] shared memory dir ${projectDir} was created by Claude Code for ${recorded}, ` +
					`not ${cwd} — their paths collapse to the same directory name. Tumble Code will use its ` +
					`isolated memory directory for this workspace. Rename one workspace to restore sharing, ` +
					`or set autoMemoryDirectory to choose an explicit isolated location.`,
			)
			collisionResults.add(cacheKey)
			return true
		}
	} catch {
		// A store we cannot read is not evidence of a collision.
	}

	return false
}

// Positive collisions are permanent for this process. Safe/empty results are
// deliberately not cached because Claude Code may add a colliding session later.
const collisionResults = new Set<string>()

/** Path to the `MEMORY.md` index for a given cwd. */
export function getAutoMemEntrypoint(cwd: string): string {
	return path.join(getAutoMemPath(cwd), AUTO_MEM_ENTRYPOINT_NAME)
}

/**
 * Containment check: does `absolutePath` live inside the memory dir for `cwd`?
 *
 * Normalizes the candidate path and uses the trailing-separator-bearing memory
 * dir so `/foo/team-evil` cannot match a memory dir at `/foo/team`.
 *
 * Returns `false` (never throws) when the module is uninitialized or memory is
 * disabled — this makes it safe to call from `validateToolUse` at any lifecycle
 * stage, including before extension activation and in unit tests that don't
 * initialize memory paths.
 */
export function isAutoMemPath(absolutePath: string, cwd: string): boolean {
	if (!_state) return false
	if (!isAutoMemoryEnabled()) return false
	if (typeof absolutePath !== "string" || absolutePath.length === 0) return false
	if (typeof cwd !== "string" || cwd.length === 0) return false
	const normalized = path.normalize(absolutePath)
	const memDir = getAutoMemPath(cwd) // ends with sep
	// `startsWith` on a sep-terminated prefix is the canonical containment check.
	if (normalized === memDir.slice(0, -1)) return true // the dir itself
	return normalized.startsWith(memDir)
}

/**
 * Validate a candidate memory base/override path. Rejects relative paths,
 * root/near-root paths, UNC paths, null bytes, and trivial tilde expansions
 * that resolve to `$HOME` — the path-traversal defense.
 *
 * Returns the normalized path with exactly one trailing separator,
 * NFC-normalized.
 *
 * @throws Error if the path is rejected.
 */
export function validateMemoryPath(candidate: string): string {
	if (typeof candidate !== "string" || candidate.length === 0) {
		throw new Error("Invalid memory directory: empty")
	}
	if (candidate.includes("\0")) {
		throw new Error("Invalid memory directory: contains null byte")
	}
	const home = homedir()
	let expanded: string
	if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\")) {
		expanded = path.join(home, candidate.slice(1))
	} else if (candidate.startsWith("~")) {
		throw new Error("Invalid memory directory: tilde expansion for other users is not supported")
	} else {
		expanded = candidate
	}
	// Reject resolving to the bare home directory.
	if (expanded === home || expanded === home + path.sep) {
		throw new Error("Invalid memory directory: resolves to home directory")
	}
	// Reject UNC paths (\\host\share or //host/share) — no remote redirects.
	// This must run before the isAbsolute check because posix treats backslash
	// as a literal char, so `\\host\share` is "relative" on posix and would
	// throw the wrong (absolute) error instead of the UNC error.
	if (/^[\\/][\\/]/.test(expanded)) {
		throw new Error("Invalid memory directory: UNC paths are not allowed")
	}
	if (!path.isAbsolute(expanded)) {
		throw new Error("Invalid memory directory: must be absolute")
	}
	// Reject drive-root ("C:\") and filesystem root ("/", length < 3 on most systems).
	// The bare-root check runs on every platform: on win32 "/" is absolute too
	// (the current drive's root, normalized to "\"), and it used to slip past the
	// drive-letter pattern.
	const normalized = path.normalize(expanded)
	if (process.platform === "win32" && /^[a-zA-Z]:[\\/]$/.test(normalized)) {
		throw new Error("Invalid memory directory: drive root is not allowed")
	}
	if (normalized === path.sep || normalized.length < 3) {
		throw new Error("Invalid memory directory: filesystem root is not allowed")
	}
	// Ensure exactly one trailing separator.
	const withSep = normalized.endsWith(path.sep) ? normalized : normalized + path.sep
	return withSep.normalize("NFC")
}

/**
 * Ensure the memory dir for `cwd` exists. In the isolated layout, first record
 * `cwd` as the owner of its project dir unless another workspace already is.
 * Logs errors: the prompt is built without memory rather than not at all.
 */
export async function ensureMemoryDirExists(cwd: string): Promise<void> {
	try {
		if (!sharesMemoryWithClaudeCode(cwd)) {
			const base = getMemoryBaseDir()
			const projectDir = path.join(base, "projects", isolatedProjectName(base, cwd))
			await fs.mkdir(projectDir, { recursive: true })
			await fs.writeFile(path.join(projectDir, OWNER_FILE), cwd, { flag: "wx" }).catch((e) => {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
			})
		}
		await fs.mkdir(getAutoMemPath(cwd), { recursive: true })
	} catch (error) {
		logger.error(
			`[memory] ensureMemoryDirExists failed for ${cwd}: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
}
