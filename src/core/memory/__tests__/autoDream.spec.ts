import fs from "fs/promises"
import os from "os"
import path from "path"

import {
	DREAM_SYSTEM_PROMPT,
	consolidateMemories,
	executeAutoDream,
	drainPendingDreams,
	resetAutoDreamState,
	_inFlightDreamsCount,
	type AutoDreamConfig,
} from "../autoDream"
import { logger } from "../../../utils/logging"
import { CLAIM_CHECK_SYSTEM_PROMPT } from "../claimCheck"
import { getAutoMemPath, initMemoryPaths, resetMemoryPaths } from "../paths"
import * as lock from "../consolidationLock"
import { readLastConsolidatedAt } from "../consolidationLock"
import * as dreamCandidates from "../dreamCandidates"
import { PAIR_STATE_FILE } from "../dreamCandidates"
import * as memoryScan from "../memoryScan"
import { FILLERS, ONE_PAIR_STORE, writeNotes } from "./dreamFixtures"

/** Two memories the candidate finder pairs up, so a dream asks the model once. */
function seedSimilarPair(memDir: string) {
	return writeNotes(memDir, ONE_PAIR_STORE)
}

/** `count` Tumble task-history entries in `workspace`, last active at `ts`. */
function sessionsIn(workspace: string, count: number, ts: number, prefix = "task") {
	return Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, ts, workspace }))
}

/** One Claude Code transcript for `cwd`, last written at `ts`, laid out as Claude Code does. */
function writeClaudeSession(claudeDir: string, cwd: string, id: string, ts: number) {
	const dir = path.join(claudeDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"))
	const record = { type: "user", cwd, sessionId: id, timestamp: new Date(ts).toISOString(), message: {} }
	return fs
		.mkdir(dir, { recursive: true })
		.then(() => fs.writeFile(path.join(dir, `${id}.jsonl`), JSON.stringify(record) + "\n"))
}

describe("autoDream session gate counts this project's sessions", () => {
	const cwd = "/fake/cwd"
	const config: AutoDreamConfig = { enabled: true, minHours: 24, minSessions: 5 }
	let tmpBase: string
	let claudeDir: string

	afterEach(async () => {
		resetAutoDreamState()
		resetMemoryPaths()
		delete process.env.CLAUDE_CONFIG_DIR
		await fs.rm(tmpBase, { recursive: true, force: true })
	})

	/** Seeds a dream-ready memory dir whose last dream was two days ago; returns that time. */
	async function setup(shareWithClaudeCode: boolean): Promise<number> {
		tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-gate-"))
		claudeDir = path.join(tmpBase, "claude")
		process.env.CLAUDE_CONFIG_DIR = claudeDir
		initMemoryPaths(path.join(tmpBase, "storage"), () => ({ autoMemoryShareWithClaudeCode: shareWithClaudeCode }))
		const memDir = getAutoMemPath(cwd)
		await fs.mkdir(memDir, { recursive: true })
		await seedSimilarPair(memDir)
		const lastAt = Date.now() - 48 * 3_600_000
		const lockPath = path.join(memDir, ".consolidate-lock")
		await fs.writeFile(lockPath, "999999")
		await fs.utimes(lockPath, lastAt / 1000, lastAt / 1000)
		return lastAt
	}

	async function dreamRan(taskHistory: Parameters<typeof executeAutoDream>[0]["taskHistory"]): Promise<boolean> {
		const query = vi.fn(async () => "KEEP")
		await executeAutoDream({ cwd, isMainAgent: true, config, taskHistory, currentTaskId: "current", query })
		await drainPendingDreams(1000)
		return query.mock.calls.length > 0
	}

	it.each([
		{ name: "five sessions of this project", extra: () => sessionsIn(cwd, 1, Date.now(), "fifth"), runs: true },
		{
			name: "other projects' sessions",
			extra: () => sessionsIn("/other/project", 10, Date.now(), "other"),
			runs: false,
		},
		{ name: "the current task", extra: () => [{ id: "current", ts: Date.now(), workspace: cwd }], runs: false },
		{
			name: "a parallel subagent",
			extra: () => [{ id: "sub", ts: Date.now(), workspace: cwd, isSubagent: true }],
			runs: false,
		},
		{ name: "a session older than the last dream", extra: () => sessionsIn(cwd, 1, 1000, "old"), runs: false },
	])("four recent Tumble sessions plus $name: dream runs = $runs", async ({ extra, runs }) => {
		await setup(false)
		expect(await dreamRan([...sessionsIn(cwd, 4, Date.now()), ...extra()])).toBe(runs)
	})

	it.each([
		{ name: "shared with Claude Code counts its recent sessions", share: true, oldOnly: false, runs: true },
		{
			name: "shared with Claude Code skips sessions before the last dream",
			share: true,
			oldOnly: true,
			runs: false,
		},
		{ name: "not shared ignores Claude Code sessions", share: false, oldOnly: false, runs: false },
	])("memory $name", async ({ share, oldOnly, runs }) => {
		const lastAt = await setup(share)
		const sessionTs = oldOnly ? lastAt - 3_600_000 : Date.now()
		await writeClaudeSession(claudeDir, cwd, "cc-1", sessionTs)
		await writeClaudeSession(claudeDir, cwd, "cc-2", sessionTs)
		expect(await dreamRan(sessionsIn(cwd, 3, Date.now()))).toBe(runs)
	})

	it("scanning one project does not delay the scan of another", async () => {
		await setup(false)
		const otherCwd = "/fake/other"
		await executeAutoDream({ cwd: otherCwd, isMainAgent: true, config, taskHistory: [], query: async () => "KEEP" })
		expect(await dreamRan(sessionsIn(cwd, 5, Date.now()))).toBe(true)
	})
})

describe("autoDream gate cascade", () => {
	let tmpBase: string
	const cwd = "/fake/cwd"
	const baseConfig: AutoDreamConfig = { enabled: true, minHours: 24, minSessions: 5 }
	const noopRunner = async () => "KEEP"

	afterEach(async () => {
		resetAutoDreamState()
		resetMemoryPaths()
		vi.useRealTimers()
		if (tmpBase) await fs.rm(tmpBase, { recursive: true, force: true })
	})

	async function setup(lastConsolidatedAt: number) {
		tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-"))
		initMemoryPaths(tmpBase, () => ({}))
		const memDir = path.join(tmpBase, "memory", "projects", "_fake_cwd", "memory")
		await fs.mkdir(memDir, { recursive: true })
		await seedSimilarPair(memDir)
		if (lastConsolidatedAt > 0) {
			const lockPath = path.join(memDir, ".consolidate-lock")
			await fs.writeFile(lockPath, "999999") // dead PID
			const t = Math.floor(lastConsolidatedAt / 1000)
			await fs.utimes(lockPath, t, t)
		}
		return memDir
	}

	it("skips when auto-dream is disabled", async () => {
		vi.setSystemTime(Date.now())
		await setup(Date.now())
		let improved = 0
		await executeAutoDream({
			cwd,
			isMainAgent: true,
			config: { ...baseConfig, enabled: false },
			taskHistory: [],
			query: noopRunner,
			onImproved: (n) => (improved = n),
		})
		expect(improved).toBe(0)
	})

	it("skips for sub-agents (isMainAgent=false)", async () => {
		vi.setSystemTime(Date.now())
		await setup(Date.now())
		let improved = 0
		await executeAutoDream({
			cwd,
			isMainAgent: false,
			config: baseConfig,
			taskHistory: [],
			query: noopRunner,
			onImproved: (n) => (improved = n),
		})
		expect(improved).toBe(0)
	})

	it("skips when the time-gate hasn't passed (< minHours)", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		await setup(now - 10 * 3_600_000) // 10h ago — under the 24h gate
		let improved = 0
		await executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: noopRunner,
			onImproved: (n) => (improved = n),
		})
		expect(improved).toBe(0)
	})

	it("skips when the session-gate hasn't passed (< minSessions)", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		await setup(now - 48 * 3_600_000) // 48h ago — time-gate passed
		// Reset the scan throttle so this run can scan.
		resetAutoDreamState()
		let improved = 0
		await executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 2, now - 1000), // 2 < 5
			currentTaskId: "current",
			query: noopRunner,
			onImproved: (n) => (improved = n),
		})
		expect(improved).toBe(0)
	})

	it("skips a pair whose note vanished during the model call, without failing the run", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		const memDir = await setup(now - 48 * 3_600_000)
		resetAutoDreamState()
		const [older, newer] = ONE_PAIR_STORE
		const keptBefore = await fs.readFile(path.join(memDir, newer.file), "utf-8")
		const runner = vi.fn(async (system: string) => {
			if (system !== DREAM_SYSTEM_PROMPT) return "KEEP"
			// Another window archives the older note while the model reads the pair.
			await fs.rm(path.join(memDir, older.file))
			return ["MERGE", "pnpm rules", older.body, newer.body].join("\n")
		})
		const loggerError = vi.spyOn(logger, "error").mockImplementation(() => {})
		const loggerInfo = vi.spyOn(logger, "info").mockImplementation(() => {})
		let improved = 0

		await executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: runner,
			onImproved: (n) => (improved = n),
		})
		await drainPendingDreams(1000)

		expect(runner.mock.calls.filter(([system]) => system === DREAM_SYSTEM_PROMPT)).toHaveLength(1)
		expect(loggerError).not.toHaveBeenCalled()
		expect(improved).toBe(0)
		expect(await fs.readFile(path.join(memDir, newer.file), "utf-8")).toBe(keptBefore)
		expect(loggerInfo).toHaveBeenCalledWith(expect.stringContaining("deleted or archived"))

		loggerError.mockRestore()
		loggerInfo.mockRestore()
	})

	it("rolls back the lock when the model call fails (non-abort)", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		const memDir = await setup(now - 48 * 3_600_000)
		resetAutoDreamState()
		// Spy on rollback to confirm it's invoked on failure.
		const rollbackSpy = vi.spyOn(lock, "rollbackConsolidationLock").mockResolvedValue(undefined)
		const failingRunner = async () => {
			throw new Error("dream failed")
		}
		await executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: failingRunner,
			onImproved: () => {},
		})
		await drainPendingDreams(1000)
		expect(rollbackSpy).toHaveBeenCalled()
		rollbackSpy.mockRestore()
	})
})

describe("autoDream double-fire guard (MEM-3)", () => {
	let tmpBase: string
	const cwd = "/fake/cwd"
	const baseConfig: AutoDreamConfig = { enabled: true, minHours: 24, minSessions: 5 }

	afterEach(async () => {
		resetAutoDreamState()
		resetMemoryPaths()
		vi.useRealTimers()
		if (tmpBase) await fs.rm(tmpBase, { recursive: true, force: true })
	})

	async function setup(lastConsolidatedAt: number) {
		tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-"))
		initMemoryPaths(tmpBase, () => ({}))
		const memDir = path.join(tmpBase, "memory", "projects", "_fake_cwd", "memory")
		await fs.mkdir(memDir, { recursive: true })
		await seedSimilarPair(memDir)
		if (lastConsolidatedAt > 0) {
			const lockPath = path.join(memDir, ".consolidate-lock")
			await fs.writeFile(lockPath, "999999") // dead PID
			const t = Math.floor(lastConsolidatedAt / 1000)
			await fs.utimes(lockPath, t, t)
		}
		return memDir
	}

	it("asks the model exactly ONCE when called again while the first dream is in flight", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		await setup(now - 48 * 3_600_000) // time-gate passed
		resetAutoDreamState()

		// Mock the lock so both callers would pass (both see dead PID / no lock).
		const acquireSpy = vi.spyOn(lock, "tryAcquireConsolidationLock").mockResolvedValue(0)
		const rollbackSpy = vi.spyOn(lock, "rollbackConsolidationLock").mockResolvedValue(undefined)

		// Runner that blocks until we resolve it — so the first dream stays
		// in flight while the second call happens.
		let resolveFirst!: () => void
		const firstPromise = new Promise<void>((r) => (resolveFirst = r))
		const runner = vi.fn(async () => {
			await firstPromise
			return "KEEP"
		})

		const ctx = {
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: runner,
			onImproved: () => {},
		}

		// The first call returns once its dream is registered; the dream stays in flight on the runner.
		await executeAutoDream(ctx)
		await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1))

		// Second call while the first dream is in flight, past the 10-minute scan throttle: only the
		// re-entry guard can block it.
		vi.setSystemTime(now + 11 * 60_000)
		await executeAutoDream(ctx)

		resolveFirst()
		await drainPendingDreams(1000)
		expect(runner).toHaveBeenCalledTimes(1)

		acquireSpy.mockRestore()
		rollbackSpy.mockRestore()
	})

	it("releases the guard so a later call runs again after the first dream settles", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		const memDir = await setup(now - 48 * 3_600_000)
		resetAutoDreamState()

		const acquireSpy = vi.spyOn(lock, "tryAcquireConsolidationLock").mockResolvedValue(0)
		const rollbackSpy = vi.spyOn(lock, "rollbackConsolidationLock").mockResolvedValue(undefined)

		const runner = vi.fn(async () => "KEEP")

		const ctx = {
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: runner,
			onImproved: () => {},
		}

		// First dream — let it complete fully.
		await executeAutoDream(ctx)
		await drainPendingDreams(1000)
		expect(runner).toHaveBeenCalledTimes(1)

		// Reset scan throttle so the second call can pass the gates.
		// (lastSessionScanAt was set by the first call.) Forget the KEEP so the pair is asked again.
		resetAutoDreamState()
		await fs.rm(path.join(memDir, PAIR_STATE_FILE))

		// Second dream — should run now that the guard released.
		await executeAutoDream(ctx)
		await drainPendingDreams(1000)
		expect(runner).toHaveBeenCalledTimes(2)

		acquireSpy.mockRestore()
		rollbackSpy.mockRestore()
	})
})

describe("drainPendingDreams (MEM-2)", () => {
	let tmpBase: string
	const cwd = "/fake/cwd"
	const baseConfig: AutoDreamConfig = { enabled: true, minHours: 24, minSessions: 5 }

	afterEach(async () => {
		resetAutoDreamState()
		resetMemoryPaths()
		vi.useRealTimers()
		if (tmpBase) await fs.rm(tmpBase, { recursive: true, force: true })
	})

	async function setup(lastConsolidatedAt: number) {
		tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-"))
		initMemoryPaths(tmpBase, () => ({}))
		const memDir = path.join(tmpBase, "memory", "projects", "_fake_cwd", "memory")
		await fs.mkdir(memDir, { recursive: true })
		await seedSimilarPair(memDir)
		if (lastConsolidatedAt > 0) {
			const lockPath = path.join(memDir, ".consolidate-lock")
			await fs.writeFile(lockPath, "999999") // dead PID
			const t = Math.floor(lastConsolidatedAt / 1000)
			await fs.utimes(lockPath, t, t)
		}
		return memDir
	}

	it("resolves immediately when nothing is in flight", async () => {
		await expect(drainPendingDreams(1000)).resolves.toBeUndefined()
	})

	it("aborts in-flight controllers when the timeout fires", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		await setup(now - 48 * 3_600_000)
		resetAutoDreamState()

		const acquireSpy = vi.spyOn(lock, "tryAcquireConsolidationLock").mockResolvedValue(0)
		const rollbackSpy = vi.spyOn(lock, "rollbackConsolidationLock").mockResolvedValue(undefined)

		let aborted = false
		// Runner that never resolves on its own — only the abort signal can end it.
		const runner = vi.fn(
			(_system: string, _user: string, signal: AbortSignal) =>
				new Promise<string>((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						aborted = true
						reject(new Error("aborted"))
					})
				}),
		)

		void executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: runner,
			onImproved: () => {},
		})
		// The abort listener exists only once the runner runs.
		await vi.waitFor(() => expect(runner).toHaveBeenCalled())

		await drainPendingDreams(20)
		expect(aborted).toBe(true)

		acquireSpy.mockRestore()
		rollbackSpy.mockRestore()
	})

	it("does not abort when dreams complete before the timeout", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		await setup(now - 48 * 3_600_000)
		resetAutoDreamState()

		const acquireSpy = vi.spyOn(lock, "tryAcquireConsolidationLock").mockResolvedValue(0)
		const rollbackSpy = vi.spyOn(lock, "rollbackConsolidationLock").mockResolvedValue(undefined)

		let aborted = false
		const runner = vi.fn(async (_system: string, _user: string, signal: AbortSignal) => {
			signal.addEventListener("abort", () => {
				aborted = true
			})
			return "KEEP"
		})

		await executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: runner,
			onImproved: () => {},
		})
		await drainPendingDreams(1000)
		expect(runner).toHaveBeenCalled()
		expect(aborted).toBe(false)

		acquireSpy.mockRestore()
		rollbackSpy.mockRestore()
	})

	it("awaited post-abort settle: registry is empty when drain returns (abort-responsive work)", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		await setup(now - 48 * 3_600_000)
		resetAutoDreamState()

		const acquireSpy = vi.spyOn(lock, "tryAcquireConsolidationLock").mockResolvedValue(0)
		const rollbackSpy = vi.spyOn(lock, "rollbackConsolidationLock").mockResolvedValue(undefined)

		// Runner that resolves ONLY when its abort signal fires — simulating
		// abort-responsive work. Pre-fix the drain returned while the registry
		// was still non-empty (the finally cleanup hadn't run yet).
		const runner = vi.fn(
			(_system: string, _user: string, signal: AbortSignal) =>
				new Promise<string>((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						reject(new Error("aborted"))
					})
				}),
		)

		void executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: runner,
			onImproved: () => {},
		})
		// Wait for the dream to register in the in-flight set.
		await vi.waitFor(() => expect(_inFlightDreamsCount()).toBe(1))

		// Main timeout (20ms) fires → abort → grace period lets it settle.
		await drainPendingDreams(20)

		// Post-fix: the grace await gives the finally block time to run,
		// so the registry is empty when drain returns.
		expect(_inFlightDreamsCount()).toBe(0)

		acquireSpy.mockRestore()
		rollbackSpy.mockRestore()
	})

	it("an aborted dream rolls the lock back, so the time gate passes again", async () => {
		const lastAt = Date.now() - 48 * 3_600_000
		const memDir = await setup(lastAt)
		resetAutoDreamState()
		const runner = vi.fn(
			(_system: string, _user: string, signal: AbortSignal) =>
				new Promise<string>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")))
				}),
		)
		await executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, Date.now() - 1000),
			currentTaskId: "current",
			query: runner,
		})
		await vi.waitFor(() => expect(runner).toHaveBeenCalled())

		await drainPendingDreams(20)

		expect(Math.floor((await readLastConsolidatedAt(memDir)) / 1000)).toBe(Math.floor(lastAt / 1000))
	})

	it("never hangs forever: drain returns even if a promise never settles after abort", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		await setup(now - 48 * 3_600_000)
		resetAutoDreamState()

		const acquireSpy = vi.spyOn(lock, "tryAcquireConsolidationLock").mockResolvedValue(0)
		const rollbackSpy = vi.spyOn(lock, "rollbackConsolidationLock").mockResolvedValue(undefined)

		// Runner that NEVER settles — not even on abort. The drain must
		// still return after main-timeout + grace (it must not hang).
		const runner = vi.fn(
			(_system: string, _user: string, _signal: AbortSignal) =>
				new Promise<string>(() => {
					// intentionally never resolves or rejects
				}),
		)

		void executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: runner,
			onImproved: () => {},
		})
		// Wait for the dream to register in the in-flight set (it has async
		// lock acquisition + gate cascade before reaching the runner).
		await vi.waitFor(() => expect(_inFlightDreamsCount()).toBe(1))

		// Use short real timeouts to keep the test fast: 20ms main + 50ms grace.
		// Use performance.now() (not Date.now()) because vi.setSystemTime
		// freezes Date.now() at a fixed value.
		const start = performance.now()
		await drainPendingDreams(20, 50)
		const elapsed = performance.now() - start
		// Drain returned — it didn't hang.
		expect(elapsed).toBeGreaterThanOrEqual(20)
		expect(elapsed).toBeLessThan(500)

		acquireSpy.mockRestore()
		rollbackSpy.mockRestore()
	})
})

describe("autoDream claim check", () => {
	let tmpBase: string
	const cwd = "/fake/cwd"
	const baseConfig: AutoDreamConfig = { enabled: true, minHours: 24, minSessions: 5 }

	afterEach(async () => {
		resetAutoDreamState()
		resetMemoryPaths()
		vi.useRealTimers()
		if (tmpBase) await fs.rm(tmpBase, { recursive: true, force: true })
	})

	it("settles a claim a newer memory resolves and reports it via onImproved", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-"))
		initMemoryPaths(tmpBase, () => ({}))
		const memDir = path.join(tmpBase, "memory", "projects", "_fake_cwd", "memory")
		await fs.mkdir(memDir, { recursive: true })
		const tokens = path.join(memDir, "project_tokens.md")
		const audit = path.join(memDir, "project_audit.md")
		await fs.writeFile(
			tokens,
			"---\ndescription: UI tokens merged; VSIX rebuild owed\ntype: project\n---\n\nTokens.\n",
		)
		await fs.writeFile(audit, "---\ndescription: Build audit\ntype: project\n---\n\nVSIX rebuilt from main.\n")
		await fs.utimes(tokens, (now - 3 * 86_400_000) / 1000, (now - 3 * 86_400_000) / 1000)
		await fs.utimes(audit, (now - 86_400_000) / 1000, (now - 86_400_000) / 1000)

		const acquireSpy = vi.spyOn(lock, "tryAcquireConsolidationLock").mockResolvedValue(0)
		const runner = vi.fn(async (system: string) => (system === CLAIM_CHECK_SYSTEM_PROMPT ? "DONE" : "KEEP"))
		let improved: string[] = []
		await executeAutoDream({
			cwd,
			isMainAgent: true,
			config: baseConfig,
			taskHistory: sessionsIn(cwd, 10, now - 1000),
			currentTaskId: "current",
			query: runner,
			onImproved: (_n, paths) => (improved = paths),
		})
		await drainPendingDreams(1000)

		expect(runner.mock.calls.filter(([system]) => system === CLAIM_CHECK_SYSTEM_PROMPT)).toHaveLength(1)
		expect(improved).toEqual([tokens])
		expect(await fs.readFile(tokens, "utf-8")).toContain("description: UI tokens merged\n")
		acquireSpy.mockRestore()
	})

	it("scans memory files once and loads dream notes once per consolidation pass", async () => {
		tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-once-"))
		const memDir = path.join(tmpBase, "memory")
		await fs.mkdir(memDir, { recursive: true })
		await seedSimilarPair(memDir)
		const scanSpy = vi.spyOn(memoryScan, "scanAllMemoryFiles")
		const loadSpy = vi.spyOn(dreamCandidates, "loadDreamNotes")
		try {
			await consolidateMemories(memDir, async () => "KEEP", new AbortController().signal, { cwd: tmpBase })
			expect(scanSpy).toHaveBeenCalledTimes(1)
			expect(loadSpy).toHaveBeenCalledTimes(1)
		} finally {
			scanSpy.mockRestore()
			loadSpy.mockRestore()
		}
	})

	it("passes the updated frontmatter description to decidePair after claim resolution", async () => {
		const now = Date.now()
		vi.setSystemTime(now)
		tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "roo-dream-desc-refresh-"))
		const memDir = path.join(tmpBase, "memory")
		await fs.mkdir(memDir, { recursive: true })
		await writeNotes(memDir, FILLERS.slice(0, 3))
		const older = path.join(memDir, "project_tokens_a.md")
		const newer = path.join(memDir, "project_tokens_b.md")
		await fs.writeFile(
			older,
			"---\ndescription: UI tokens rebuild; VSIX rebuild owed\ntype: project\n---\n\nTokens rebuild pipeline uses turbo build.\n",
		)
		await fs.writeFile(
			newer,
			"---\ndescription: UI tokens rebuild audit\ntype: project\n---\n\nVSIX rebuilt from main. Tokens rebuild pipeline uses turbo build.\n",
		)
		await fs.utimes(older, (now - 3 * 86_400_000) / 1000, (now - 3 * 86_400_000) / 1000)
		await fs.utimes(newer, (now - 86_400_000) / 1000, (now - 86_400_000) / 1000)

		const scanSpy = vi.spyOn(memoryScan, "scanAllMemoryFiles")
		const loadSpy = vi.spyOn(dreamCandidates, "loadDreamNotes")
		const dreamPrompts: string[] = []
		try {
			await consolidateMemories(
				memDir,
				async (system, user) => {
					if (system === CLAIM_CHECK_SYSTEM_PROMPT) return "DONE"
					if (system === DREAM_SYSTEM_PROMPT) dreamPrompts.push(user)
					return "KEEP"
				},
				new AbortController().signal,
			)
			expect(scanSpy).toHaveBeenCalledTimes(1)
			expect(loadSpy).toHaveBeenCalledTimes(1)
			expect(dreamPrompts).toHaveLength(1)
			expect(dreamPrompts[0]).toContain("Summary: UI tokens rebuild\n")
			expect(dreamPrompts[0]).not.toContain("VSIX rebuild owed")
		} finally {
			scanSpy.mockRestore()
			loadSpy.mockRestore()
		}
	})
})
