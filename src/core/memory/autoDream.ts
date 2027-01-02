/**
 * autoDream — periodic memory consolidation.
 *
 * Ported from Claude Code's `services/autoDream/autoDream.ts`. Runs (best-effort,
 * fire-and-forget) after a task completes, gated on:
 * 1. auto-dream enabled + auto-memory enabled;
 * 2. **Time gate**: hours since `lastConsolidatedAt` ≥ `minHours` (default 24);
 * 3. **Session gate**: sessions of this project active after `lastConsolidatedAt`
 *    ≥ `minSessions` (default 5): Tumble tasks in this workspace, plus Claude
 *    Code sessions when the memory dir is shared with Claude Code;
 * 4. **Lock**: `tryAcquireConsolidationLock` (cross-process mutual exclusion).
 *
 * The scan throttle (10 min) prevents re-scanning every turn while the
 * session-gate is pending. A run that fails or is aborted (shutdown drain)
 * rolls the lock mtime back, once, so the time-gate re-passes immediately;
 * the scan throttle becomes the effective backoff.
 *
 * The consolidation itself is small and mostly deterministic, so it works on
 * small local models (the earlier design ran a 10-turn agent that re-sent a
 * 25-60k token prompt on every turn):
 * 1. the snapshot drift check ({@link checkSnapshotDrift}, no model) compares
 *    the default branch on each memory's last-change day with today's and
 *    notes, at the top of the memory, the paths, code names and stated
 *    dependency versions it names that changed since;
 * 2. the claim check ({@link verifyTimeBoundClaims}) settles time-bound
 *    clauses ("VSIX rebuild owed") that git or a newer memory shows finished:
 *    one-word DONE/STILL answers, at most `MAX_CLAIM_QUERIES` per dream;
 * 3. the code picks at most {@link MAX_DREAM_QUERIES} pairs of memories that
 *    look like the same topic (same type, similar whole text, see
 *    dreamCandidates.ts) and not answered before;
 * 4. for each pair ONE small completion answers KEEP, DROP 1/2, MERGE with
 *    the merged text, or CONFLICT with the old and the new sentence; the code
 *    checks the answer and writes it (dreamConflicts.ts): a merge that loses
 *    facts is refused, a conflict is never merged away but written as a dated
 *    note in both files;
 * 5. the code repairs the MEMORY.md index (dead links out, unindexed files in).
 * A folded, dropped or wholly outdated memory moves to `.archive/`, it is
 * never deleted, and a file the dream edits in place is copied there first.
 */

import fs from "fs/promises"

import { listClaudeSessions, samePath } from "@tumble-code/agent-interchange"

import { logger } from "../../utils/logging"
import { getAutoMemPath, isAutoMemoryEnabled, sharesMemoryWithClaudeCode } from "./paths"
import {
	holdConsolidationLock,
	readLastConsolidatedAt,
	rollbackConsolidationLock,
	tryAcquireConsolidationLock,
} from "./consolidationLock"
import { drainInFlight } from "./extractMemories"
import { scanAllMemoryFiles } from "./memoryScan"
import { archiveMemory, syncMemoryIndex } from "./memoryFiles"
import {
	type ConflictAnswer,
	type MergeAnswer,
	checkConflict,
	checkDrop,
	checkMerge,
	isSettledConflict,
	writeConflict,
	writeMerge,
} from "./dreamConflicts"
import { type SideQuery } from "./relevance"
import { verifyTimeBoundClaims } from "./claimCheck"
import { checkSnapshotDrift } from "./snapshotDrift"
import {
	type DreamNote,
	type PairVerdict,
	findDreamCandidates,
	isAnswered,
	loadDreamNotes,
	readPairState,
	rememberPair,
	writePairState,
} from "./dreamCandidates"
import { type ClaimEvidenceLookup, createGitClaimEvidenceLookup } from "./claimEvidence"

/** Scan throttle: don't re-check the session gate more often than this. */
const SESSION_SCAN_INTERVAL_MS = 10 * 60 * 1000 // 10 min

export interface AutoDreamConfig {
	enabled: boolean
	minHours: number
	minSessions: number
}

/** The task-history fields the session gate reads; `ts` is the task's last activity. */
export interface DreamHistoryItem {
	id: string
	ts: number
	workspace?: string
	isSubagent?: boolean
}

export interface AutoDreamContext {
	cwd: string
	/** Whether this is the main agent (sub-agents are excluded). */
	isMainAgent: boolean
	/** The dream config (from settings). */
	config: AutoDreamConfig
	/** Tumble's task history, all workspaces (for the session gate). */
	taskHistory: ReadonlyArray<DreamHistoryItem>
	/** The current session's task id — excluded from the session count. */
	currentTaskId?: string
	/** The one-shot completion each merge decision asks. */
	query: SideQuery
	/** Looks up the refs a time-bound clause names; defaults to the git repository at `cwd`. */
	evidence?: ClaimEvidenceLookup
	/** Called with an "Improved N memories" notice on success (may be a no-op). */
	onImproved?: (count: number, paths: string[]) => void
}

// Last session-gate scan per memory dir.
const lastSessionScanAt = new Map<string, number>()

// Module-scoped in-flight state — mirrors extractMemories.ts so the two
// read identically. Used by drainPendingDreams (MEM-2) to await/abort
// in-flight dreams on shutdown instead of orphaning them.
let inFlightDreams = new Set<Promise<void>>()
const inFlightDreamControllers = new Set<AbortController>()

// Per-memory-dir re-entry guard (MEM-3): prevents double-fired dreams from
// racing through the PID lock when both see no lock / a dead PID and both
// write the same process.pid. This is in-process re-entry protection
// complementing the cross-process PID lock.
const activeDreamDirs = new Set<string>()

/** Reset module state — for tests only. */
export function resetAutoDreamState(): void {
	lastSessionScanAt.clear()
	inFlightDreams = new Set()
	inFlightDreamControllers.clear()
	activeDreamDirs.clear()
}

/** @internal — test only */
export function _inFlightDreamsCount(): number {
	return inFlightDreams.size
}

/** Upper bound on model calls per dream. */
const MAX_DREAM_QUERIES = 5

export const DREAM_SYSTEM_PROMPT = [
	"You tidy a memory store. You get two memory files. File 1 is the older one, File 2 the newer one.",
	"Go through the steps in order and answer with the block of the first step that fits.",
	"",
	"STEP 1. Different topics, or you are not sure? Answer:",
	"KEEP",
	"",
	"STEP 2. File 2 changes or contradicts something File 1 says (a decision, rule or fact that is no longer true)? Answer:",
	"CONFLICT",
	"SCOPE: WHOLE (nothing in File 1 is still true) or PART (some of File 1 is still true)",
	"OLD: <one sentence from File 1 that is no longer true, copied word for word>",
	"NEW: <one sentence from File 2 that replaced it, copied word for word>",
	"SINCE: <the YYYY-MM-DD date written in File 2 when it changed, or UNKNOWN>",
	"",
	"STEP 3. One file says nothing the other one does not? Answer DROP 1 or DROP 2 (the file that adds nothing):",
	"DROP 1",
	"",
	"STEP 4. Same topic and no contradiction: duplicates, or one file completes the other? Answer:",
	"MERGE",
	"<one-line summary>",
	"<merged text: every fact from both files, nothing left out>",
	"",
	'Example 1. File 1: "The npm script `changeset:version` copies `CHANGELOG.md` into `src/`, runs `changeset version`, then copies back. Versioning was reset to 1.0.0 on 2026-08-26." File 2: "Since 2026-10-25 `pnpm changeset:version` runs `changeset version`, then `scripts/format-changelog.mjs`." Answer:',
	"CONFLICT",
	"SCOPE: PART",
	"OLD: The npm script `changeset:version` copies `CHANGELOG.md` into `src/`, runs `changeset version`, then copies back.",
	"NEW: Since 2026-10-25 `pnpm changeset:version` runs `changeset version`, then `scripts/format-changelog.mjs`.",
	"SINCE: 2026-10-25",
	"",
	'Example 2. File 1: "VS Code writes ONE section, `vscode`, of `cli-settings.json`." File 2: "On 2026-11-25 the owner decided on one config: provider profiles live in `settings.json`, the `vscode` section is gone." Answer:',
	"CONFLICT",
	"SCOPE: WHOLE",
	"OLD: VS Code writes ONE section, `vscode`, of `cli-settings.json`.",
	"NEW: On 2026-11-25 the owner decided on one config: provider profiles live in `settings.json`, the `vscode` section is gone.",
	"SINCE: 2026-11-25",
	"",
	'Example 3. File 1: "`asr-server/`: `supervisor.py` starts the gateways; they share one port through `SO_REUSEPORT`." File 2: "Load tests of `asr-server/` on epyc: 120 streams under 300 ms with four decode workers." Answer:',
	"MERGE",
	"asr-server design and its load test results",
	"`asr-server/`: `supervisor.py` starts the gateways; they share one port through `SO_REUSEPORT`.",
	"Load tests on epyc: 120 streams under 300 ms with four decode workers.",
	"",
	"Copy OLD and NEW exactly as they are written, never translate or shorten them.",
	"Write the summary and the merged text in English. Translate quoted user words into English by meaning and tone; keep names, paths and code unchanged.",
	"Write nothing else.",
].join("\n")

/**
 * The second, narrower question a CONFLICT must pass: weak models answer CONFLICT for notes that agree.
 * Each sentence comes with its note's description, which the model needs to see what the sentence is about.
 */
export const CONFLICT_CONFIRM_PROMPT = [
	"You compare two statements about the same project.",
	"Statement A was written first. Statement B was written later.",
	"Question: does B say that A is no longer true (B replaces, reverses or forbids what A says)?",
	"If B only repeats, confirms, narrows or adds detail to A, the answer is NO.",
	"Answer with exactly one word: YES or NO.",
].join("\n")

function stripFrontmatter(content: string): string {
	return content.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, "").trim()
}

export type DreamVerdict =
	| { kind: "keep" }
	| { kind: "drop"; which: 1 | 2 }
	| ({ kind: "merge" } & MergeAnswer)
	| ({ kind: "conflict" } & ConflictAnswer)
	| { kind: "refused"; reason: string }
	| { kind: "unanswered" }

/** The value of a `LABEL: value` line, without bullets, bold marks and surrounding quotes. */
function labelled(lines: ReadonlyArray<string>, label: string): string | undefined {
	for (const line of lines) {
		const m = new RegExp(`^[\\s>*-]*${label}\\s*\\**\\s*:\\s*\\**\\s*(.*)$`, "i").exec(line)
		if (m) return m[1].replace(/\*+$/, "").trim()
	}
	return undefined
}

function parseConflict(rest: ReadonlyArray<string>): DreamVerdict {
	const scope = labelled(rest, "SCOPE")?.split(/\s/)[0]?.toUpperCase()
	const old = labelled(rest, "OLD")
	const newer = labelled(rest, "NEW")
	const since = labelled(rest, "SINCE")
	if ((scope !== "PART" && scope !== "WHOLE") || !old || !newer || since === undefined) {
		return { kind: "refused", reason: "CONFLICT without SCOPE, OLD, NEW or SINCE" }
	}
	return {
		kind: "conflict",
		scope: scope === "WHOLE" ? "whole" : "part",
		old,
		new: newer,
		since: /\d{4}-\d{2}-\d{2}/.exec(since)?.[0],
	}
}

function answerText(answer: string): string {
	return (typeof answer === "string" ? answer : "")
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/```[a-z]*\n?/gi, "")
		.trim()
}

/**
 * Parse a dream answer. Anything unrecognised (an empty answer when a thinking
 * model ran out of tokens, prose, a MERGE without its text) is unanswered:
 * nothing is written and the pair is asked again next run.
 */
export function parseDreamVerdict(answer: string): DreamVerdict {
	const lines = answerText(answer).split("\n")
	const first = (lines[0] ?? "").replace(/[*#`]/g, "").trim().toUpperCase()
	const drop = /^DROP\s*(?:FILE\s*)?([12])\b/.exec(first)
	if (drop) return { kind: "drop", which: drop[1] === "1" ? 1 : 2 }
	if (/^CONFLICT\b/.test(first)) return parseConflict(lines.slice(1))
	if (/^MERGE\b/.test(first)) {
		const rest = lines.slice(1).map((l) => l.trimEnd())
		while (rest.length > 0 && !rest[0].trim()) rest.shift()
		const description = (rest[0] ?? "").replace(/^(?:summary|description)\s*:\s*/i, "").trim()
		const body = rest.slice(1).join("\n").trim()
		if (description && body) return { kind: "merge", description, body }
		return { kind: "unanswered" }
	}
	if (/^KEEP\b/.test(first)) return { kind: "keep" }
	return { kind: "unanswered" }
}

/**
 * Whether a note of the pair changed while the model read it: an extraction,
 * here or in another window, may have appended to it, or another dream may
 * have archived or deleted it. Writing the answer would lose that text, so the
 * pair is asked again next run.
 */
async function changedMeanwhile(pair: [DreamNote, DreamNote]): Promise<boolean> {
	for (const note of pair) {
		let current: string
		try {
			current = await fs.readFile(note.header.filePath, "utf-8")
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
			logger.info(
				`[memory] autoDream skipped ${note.header.filename}: it was deleted or archived while the model read it`,
			)
			return true
		}
		if (current !== note.content) {
			logger.info(`[memory] autoDream skipped ${note.header.filename}: it changed while the model read it`)
			return true
		}
	}
	return false
}

/** `outdated` is a CONFLICT of SCOPE WHOLE: the older note moved to the archive. */
type PairOutcome = "drop" | "merge" | "conflict" | "outdated" | "unanswered" | PairVerdict

async function decidePair(
	memoryDir: string,
	pair: [DreamNote, DreamNote],
	query: SideQuery,
	signal: AbortSignal,
	today: string,
): Promise<{ outcome: PairOutcome; changed: string[]; archived: string[] }> {
	const [a, b] = pair.map((n) => n.header)
	const [bodyA, bodyB] = pair.map((n) => stripFrontmatter(n.content))
	const show = (n: number, note: DreamNote, body: string) =>
		[
			`File ${n}: ${note.header.filename} (dated ${note.day})`,
			`Summary: ${note.header.description ?? ""}`,
			body,
		].join("\n")
	const answer = await query(DREAM_SYSTEM_PROMPT, `${show(1, pair[0], bodyA)}\n\n${show(2, pair[1], bodyB)}`, signal)
	const verdict = parseDreamVerdict(answer)
	const unanswered = { outcome: "unanswered" as const, changed: [], archived: [] }
	const refuse = (reason: string) => {
		logger.info(`[memory] autoDream refused an answer about ${a.filename} and ${b.filename}: ${reason}`)
		return { outcome: "refused" as const, changed: [], archived: [] }
	}
	if (verdict.kind === "refused") return refuse(verdict.reason)
	if (verdict.kind === "drop") {
		const [dropped, kept] = verdict.which === 1 ? pair : [pair[1], pair[0]]
		const lost = checkDrop(dropped, kept)
		if (lost) return refuse(lost)
		if (await changedMeanwhile(pair)) return unanswered
		await archiveMemory(memoryDir, dropped.header)
		return { outcome: "drop", changed: [dropped.header.filePath], archived: [dropped.header.filePath] }
	}
	if (verdict.kind === "merge") {
		const lost = checkMerge(pair, verdict)
		if (lost) return refuse(lost)
		if (await changedMeanwhile(pair)) return unanswered
		return {
			outcome: "merge",
			changed: await writeMerge(memoryDir, pair, verdict, today),
			archived: [pair[1].header.filePath],
		}
	}
	if (verdict.kind === "conflict") {
		const checked = checkConflict(pair, verdict)
		if ("refusal" in checked) return refuse(checked.refusal)
		const confirm = await query(
			CONFLICT_CONFIRM_PROMPT,
			`A (from a note about: ${a.description ?? ""}):\n${verdict.old}\n\n` +
				`B (from a later note about: ${b.description ?? ""}):\n${verdict.new}`,
			signal,
		)
		if (!/^\W*YES\b/i.test(answerText(confirm))) return refuse("the newer sentence does not replace the older one")
		if (await changedMeanwhile(pair)) return unanswered
		const changed = await writeConflict(memoryDir, pair, verdict, checked.boundary)
		return {
			outcome: verdict.scope === "whole" ? "outdated" : "conflict",
			changed,
			archived: verdict.scope === "whole" ? [pair[0].header.filePath] : [],
		}
	}
	if (verdict.kind === "unanswered") {
		logger.info(`[memory] autoDream got no usable answer about ${a.filename} and ${b.filename}`)
		return unanswered
	}
	return { outcome: "keep", changed: [], archived: [] }
}

/**
 * One consolidation pass: the snapshot drift check (when `cwd` is given), the
 * claim check, the decisions on the candidate pairs, the index repair, then
 * one summary log line, also when nothing changed.
 * Returns the memory files changed (archived ones included).
 */
export async function consolidateMemories(
	memoryDir: string,
	query: SideQuery,
	signal: AbortSignal,
	options: { evidence?: ClaimEvidenceLookup; cwd?: string } = {},
): Promise<string[]> {
	const { evidence, cwd } = options
	const memories = await scanAllMemoryFiles(memoryDir, signal)
	const drift = cwd ? await checkSnapshotDrift({ memoryDir, memories, cwd, signal }) : []
	const claims = await verifyTimeBoundClaims({
		memoryDir,
		memories,
		query,
		evidence,
		signal,
	})
	const changed = [...drift, ...claims]
	const today = new Date().toISOString().slice(0, 10)
	const answers = await readPairState(memoryDir)
	const answersRead = JSON.stringify(answers)
	const notes = await loadDreamNotes(memories)
	const pairs = findDreamCandidates(
		notes,
		(older, newer) => isAnswered(answers, older, newer, today) || isSettledConflict(older, newer),
	)
	const asked = pairs.slice(0, MAX_DREAM_QUERIES)
	const outcomes: Record<PairOutcome, number> = {
		keep: 0,
		drop: 0,
		merge: 0,
		conflict: 0,
		outdated: 0,
		refused: 0,
		unanswered: 0,
	}
	const mutatedAfterLoad = new Set<string>()
	const archived = new Set<string>()
	for (const pair of asked) {
		if (signal.aborted) throw new Error("aborted")
		const { outcome, changed: edited, archived: removed } = await decidePair(memoryDir, pair, query, signal, today)
		outcomes[outcome]++
		changed.push(...edited)
		for (const p of edited) mutatedAfterLoad.add(p)
		for (const p of removed) archived.add(p)
		if (outcome === "keep" || outcome === "refused") rememberPair(answers, ...pair, outcome, today)
	}
	const currentMemories = claims.length > 0 ? notes.map((n) => n.header) : memories
	const remainingMemories =
		archived.size > 0 ? currentMemories.filter((m) => !archived.has(m.filePath)) : currentMemories
	const remainingNotes =
		mutatedAfterLoad.size > 0 ? notes.filter((n) => !mutatedAfterLoad.has(n.header.filePath)) : notes
	await writePairState(memoryDir, answers, remainingNotes, answersRead)
	await syncMemoryIndex(memoryDir, remainingMemories)
	logger.info(
		`[memory] autoDream ${memoryDir}: drift ${drift.length}, claims ${claims.length}, ` +
			`pairs found ${pairs.length}, asked ${asked.length}, keep ${outcomes.keep}, drop ${outcomes.drop}, ` +
			`merge ${outcomes.merge}, conflict ${outcomes.conflict + outcomes.outdated} (whole ${outcomes.outdated}), ` +
			`refused ${outcomes.refused}, unanswered ${outcomes.unanswered}`,
	)
	return [...new Set(changed)]
}

/**
 * Sessions of `context.cwd` active after `sinceMs`: Tumble tasks other than the
 * current one and parallel subagents (part of their parent's session), plus
 * Claude Code's sessions when both agents share this memory dir.
 */
function countProjectSessionsSince(context: AutoDreamContext, sinceMs: number): number {
	const tumble = context.taskHistory.filter(
		(h) => !h.isSubagent && h.id !== context.currentTaskId && h.ts > sinceMs && samePath(h.workspace, context.cwd),
	).length
	const claude = sharesMemoryWithClaudeCode(context.cwd)
		? listClaudeSessions({ cwd: context.cwd, since: sinceMs }).length
		: 0
	return tumble + claude
}

/**
 * Run the auto-dream gate cascade + consolidation. Fire-and-forget by the
 * caller (the lifecycle hook calls with `void`).
 *
 * Returns the number of memories improved (0 if the gate was closed or the
 * dream wrote nothing).
 */
export async function executeAutoDream(context: AutoDreamContext): Promise<void> {
	if (!isAutoMemoryEnabled() || !context.isMainAgent || !context.config.enabled) return

	const memoryDir = getAutoMemPath(context.cwd)

	// MEM-3: in-process re-entry guard. If a dream for this memory dir is
	// already in flight, bail immediately — prevents double-fired dreams from
	// racing through the PID lock (both callers see no lock / a dead PID,
	// both write the same process.pid, both pass verification). This is
	// in-process protection complementing the cross-process PID lock.
	if (activeDreamDirs.has(memoryDir)) return

	const lastAt = await readLastConsolidatedAt(memoryDir)
	const hoursSince = (Date.now() - lastAt) / 3_600_000
	if (hoursSince < context.config.minHours) return

	// Scan throttle: once the time-gate passes, it keeps passing every turn
	// (the mtime doesn't advance). Cap the session-gate scan to every 10 min.
	const now = Date.now()
	if (now - (lastSessionScanAt.get(memoryDir) ?? 0) < SESSION_SCAN_INTERVAL_MS) return
	lastSessionScanAt.set(memoryDir, now)

	if (countProjectSessionsSince(context, lastAt) < context.config.minSessions) return

	const priorMtime = await tryAcquireConsolidationLock(memoryDir)
	if (priorMtime === null) return // held by another process

	// Re-check the re-entry guard after the async lock acquisition — a
	// double-fired caller may have already entered between the initial check
	// and the lock acquire. This closes the narrow race window.
	if (activeDreamDirs.has(memoryDir)) {
		await rollbackConsolidationLock(memoryDir, priorMtime)
		return
	}

	activeDreamDirs.add(memoryDir)

	const controller = new AbortController()

	// Declare the promise holder first so the `finally` can deregister itself
	// without a use-before-assignment error.
	const run: Promise<void> | undefined = (async () => {
		const release = holdConsolidationLock(memoryDir)
		let finished = false
		try {
			const evidence = context.evidence ?? createGitClaimEvidenceLookup(context.cwd)
			const changed = await consolidateMemories(memoryDir, context.query, controller.signal, {
				evidence,
				cwd: context.cwd,
			})
			finished = true
			if (changed.length > 0 && context.onImproved) {
				context.onImproved(changed.length, changed)
			}
		} catch (e) {
			// An abort (drainPendingDreams at shutdown) is no failure worth a log line.
			if (!controller.signal.aborted) {
				logger.error(`[memory] autoDream failed: ${e instanceof Error ? e.message : String(e)}`)
			}
		} finally {
			await release()
			// Not finished: roll the lock mtime back so the time-gate re-passes;
			// the scan throttle becomes the effective backoff (next attempt ≥ 10 min later).
			if (!finished) await rollbackConsolidationLock(memoryDir, priorMtime)
			activeDreamDirs.delete(memoryDir)
			if (run) inFlightDreams.delete(run)
			inFlightDreamControllers.delete(controller)
		}
	})()
	// Registered together so the `finally` above always deregisters both.
	inFlightDreamControllers.add(controller)
	inFlightDreams.add(run)
}

/**
 * Await in-flight dreams with a soft timeout. Called on shutdown alongside
 * {@link drainPendingExtraction}. The timeout is `.unref()`'d so it never
 * blocks process exit. When the timeout fires with dreams still pending,
 * abort their controllers so live sub-tasks are cancelled instead of
 * orphaned (MEM-2). After aborting, a bounded grace period (5s) is awaited
 * so aborted work can settle and deregister before the drain returns.
 */
export async function drainPendingDreams(timeoutMs: number = 60_000, graceMs: number = 5_000): Promise<void> {
	await drainInFlight(inFlightDreams, inFlightDreamControllers, timeoutMs, graceMs)
}
