/**
 * autoDream consolidation lock — the lock-as-timestamp primitive.
 *
 * Ported from Claude Code's `services/autoDream/consolidationLock.ts`. The lock
 * file (`.consolidate-lock`) lives inside the memory dir and has a dual
 * purpose: its mtime IS `lastConsolidatedAt`, and its body is the holder's PID.
 *
 * Correctness properties:
 * - **Race guard**: two reclaimers both write → last wins the PID → loser bails
 *   on re-read.
 * - **Dead-PID reclaim**: if the holder PID is no longer running, reclaim.
 * - **Stale-PID reclaim**: even if the PID is live, if the lock is older than
 *   `HOLDER_STALE_MS` (1h), reclaim (guards against PID reuse). A run keeps
 *   its lock fresh ({@link holdConsolidationLock}), so only a holder that
 *   stopped looks stale.
 * - **Rollback clears the PID body**: on fork failure, rewind the mtime to the
 *   pre-acquire value so the time-gate re-passes, AND clear the PID body so our
 *   still-running process doesn't look like a holder. `priorMtime === 0` →
 *   unlink (restore no-file).
 */

import fs from "fs/promises"
import { join } from "path"
import { execFileSync } from "child_process"

import { writeFileAtomic } from "@tumble-code/core/fs"

import { logger } from "../../utils/logging"

const LOCK_FILE = ".consolidate-lock"
/** Stale past this even if the PID is live (PID reuse guard). */
export const HOLDER_STALE_MS = 60 * 60 * 1000 // 1 hour
/** How often a running dream re-stamps its lock, well inside {@link HOLDER_STALE_MS}. */
export const HEARTBEAT_MS = 5 * 60 * 1000

function lockPath(memoryDir: string): string {
	return join(memoryDir, LOCK_FILE)
}

/** mtime of the lock file = lastConsolidatedAt. 0 if absent. Per-turn cost: one stat. */
export async function readLastConsolidatedAt(memoryDir: string): Promise<number> {
	try {
		const s = await fs.stat(lockPath(memoryDir))
		return s.mtimeMs
	} catch {
		return 0
	}
}

/** Best-effort check whether a process with the given PID is running. */
function isProcessRunning(pid: number): boolean {
	if (!pid || pid <= 0) return false
	try {
		// `process.kill(pid, 0)` throws if the process doesn't exist (or no permission).
		// We treat EPERM as "running" (the process exists, we just can't signal it).
		process.kill(pid, 0)
		return true
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code
		return code === "EPERM"
	}
}

/**
 * Try to acquire the consolidation lock.
 *
 * @returns the pre-acquire mtime (for {@link rollbackConsolidationLock}) on
 *   success, or `null` if the lock is held by a live/recent PID (loser of a
 *   race, or a genuine holder).
 */
export async function tryAcquireConsolidationLock(memoryDir: string): Promise<number | null> {
	const path = lockPath(memoryDir)
	let mtimeMs: number | undefined
	let holderPid: number | undefined
	try {
		const [s, raw] = await Promise.all([fs.stat(path), fs.readFile(path, "utf8")])
		mtimeMs = s.mtimeMs
		const parsed = parseInt(raw.trim(), 10)
		holderPid = Number.isFinite(parsed) ? parsed : undefined
	} catch {
		/* ENOENT — no prior lock */
	}

	if (mtimeMs !== undefined && Date.now() - mtimeMs < HOLDER_STALE_MS) {
		if (holderPid !== undefined && isProcessRunning(holderPid)) {
			return null // held by a live PID
		}
		// Dead PID or unparseable body — reclaim.
	}

	await fs.mkdir(memoryDir, { recursive: true })
	await writeFileAtomic(path, String(process.pid))

	// Two reclaimers both write → last wins the PID. Loser bails on re-read.
	let verify: string
	try {
		verify = await fs.readFile(path, "utf8")
	} catch {
		return null
	}
	if (parseInt(verify.trim(), 10) !== process.pid) return null

	return mtimeMs ?? 0 // pre-acquire mtime for rollback
}

/**
 * Rollback the lock on fork failure: rewind the mtime to `priorMtime` so the
 * time-gate re-passes, and clear the PID body so our still-running process
 * doesn't look like a holder.
 *
 * `priorMtime === 0` → unlink (restore the no-file state).
 */
export async function rollbackConsolidationLock(memoryDir: string, priorMtime: number): Promise<void> {
	const path = lockPath(memoryDir)
	try {
		if (priorMtime === 0) {
			await fs.unlink(path)
			return
		}
		await fs.writeFile(path, "") // clear PID body
		const t = priorMtime / 1000 // utimes accepts fractional seconds
		await fs.utimes(path, t, t)
	} catch (e) {
		logger.error(
			`[memory] rollbackConsolidationLock failed — next trigger delayed to minHours: ${
				e instanceof Error ? e.message : String(e)
			}`,
		)
	}
}

/**
 * Keep the lock fresh while a run holds it: re-stamp its mtime every
 * {@link HEARTBEAT_MS}, so another process never takes over a long live run.
 * Returns the release, to be awaited before a rollback rewinds the mtime.
 */
export function holdConsolidationLock(memoryDir: string): () => Promise<void> {
	const path = lockPath(memoryDir)
	let stamping = Promise.resolve()
	const timer = setInterval(() => {
		const now = Date.now() / 1000
		stamping = fs.utimes(path, now, now).catch((e) => {
			logger.error(`[memory] consolidation lock heartbeat failed: ${e instanceof Error ? e.message : String(e)}`)
		})
	}, HEARTBEAT_MS)
	timer.unref?.()
	return async () => {
		clearInterval(timer)
		await stamping
	}
}

/**
 * Optimistically stamp the lock mtime (manual `/dream` entry). No completion
 * hook, so the auto-trigger won't immediately re-fire.
 */
export async function recordConsolidation(memoryDir: string): Promise<void> {
	const path = lockPath(memoryDir)
	try {
		await fs.mkdir(memoryDir, { recursive: true })
		// Touch: create if absent, update mtime if present.
		const now = Math.floor(Date.now() / 1000)
		try {
			await fs.utimes(path, now, now)
		} catch (e) {
			if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
				await fs.writeFile(path, String(process.pid))
			} else {
				throw e
			}
		}
	} catch (e) {
		logger.error(`[memory] recordConsolidation failed: ${e instanceof Error ? e.message : String(e)}`)
	}
}

// Re-export for tests that need to simulate a "live PID" without a real process.
export const _isProcessRunning = isProcessRunning
export { execFileSync as _execFileSync }
