import { listAntigravitySessions, readAntigravitySession, type AntigravityStoreOptions } from "./readers/antigravity.js"
import { listClaudeSessions, readClaudeSession } from "./readers/claude-code.js"
import { listTumbleSessions, readTumbleSession, type TumbleStoreOptions } from "./readers/tumble-code.js"
import type { AgentKind, ListOptions, ReadOptions, Session, SessionSummary } from "./types.js"

export * from "./types.js"
export {
	antigravityBrainDir,
	antigravityDbPath,
	antigravityDir,
	claudeConfigDir,
	claudePlansDir,
	claudeProjectDirs,
	claudeProjectsDir,
	claudeSlug,
	handoffDir,
	samePath,
	tumbleStorageRoots,
	tumbleTaskRoots,
} from "./locate.js"
export { normalizeContent, oneLine, textOf } from "./normalize.js"
export { actionKindOf, extractActions } from "./tools.js"
export {
	collectFacts,
	formatTime,
	metaLines,
	renderBriefing,
	renderSessionList,
	type BriefingFacts,
	type BriefingOptions,
} from "./briefing.js"
export { renderTranscript, type TranscriptOptions, type TranscriptPage } from "./transcript.js"
export {
	createHandoff,
	handoffSummary,
	listHandoffs,
	readHandoff,
	renderHandoffList,
	updateHandoff,
	type CreateHandoffOptions,
	type Handoff,
	type HandoffMeta,
	type HandoffStatus,
	type UpdateHandoffOptions,
} from "./handoffs.js"
export { listPlans, readPlan, renderPlanList, type PlanDoc, type PlanSource } from "./plans.js"
export { renderSearchHits, searchSessions, type SearchHit, type SearchOptions } from "./search.js"
export {
	claudeProjectCwd,
	claudeProjectCwds,
	findClaudeSessionFile,
	listClaudeSessions,
	readClaudeSession,
} from "./readers/claude-code.js"
export {
	findAntigravityTranscriptFile,
	listAntigravitySessions,
	readAntigravitySession,
	type AntigravityStoreOptions,
} from "./readers/antigravity.js"
export {
	findTumbleTaskDir,
	listTumbleSessions,
	readTumbleSession,
	type TumbleStoreOptions,
} from "./readers/tumble-code.js"

/** Sessions from all agents, newest first. */
export function listSessions(
	options: ListOptions & { agent?: AgentKind } & TumbleStoreOptions & AntigravityStoreOptions = {},
): SessionSummary[] {
	const { agent, limit, storageRoots, antigravityDir: agDir, ...rest } = options

	const summaries = [
		...(!agent || agent === "claude-code" ? listClaudeSessions(rest) : []),
		...(!agent || agent === "tumble-code" ? listTumbleSessions({ ...rest, storageRoots }) : []),
		...(!agent || agent === "antigravity" ? listAntigravitySessions({ ...rest, antigravityDir: agDir }) : []),
	].sort((a, b) => b.updatedAt - a.updatedAt)

	return limit ? summaries.slice(0, limit) : summaries
}

/**
 * Read a session by id, from whichever store holds it.
 *
 * Ids are disjoint in practice (Claude Code and Antigravity use UUIDs in
 * separate stores, Tumble Code uses ULID-shaped directories), so `agent` is
 * only needed to skip a lookup, not to disambiguate.
 */
export async function readSession(
	id: string,
	options: ReadOptions & { agent?: AgentKind } & TumbleStoreOptions & AntigravityStoreOptions = {},
): Promise<Session | undefined> {
	const { agent, storageRoots, antigravityDir: agDir, ...rest } = options

	if (!agent || agent === "claude-code") {
		const session = await readClaudeSession(id, rest)

		if (session) {
			return session
		}
	}

	if (!agent || agent === "tumble-code") {
		const session = await readTumbleSession(id, { ...rest, storageRoots })

		if (session) {
			return session
		}
	}

	if (!agent || agent === "antigravity") {
		const session = await readAntigravitySession(id, { ...rest, antigravityDir: agDir })

		if (session) {
			return session
		}
	}

	return undefined
}
