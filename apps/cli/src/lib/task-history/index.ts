import os from "os"
import path from "path"

import { arePathsEqual, readTaskSessionsFromStoragePath, type TaskSessionEntry } from "@tumble-code/core/cli"

import { loadSettings } from "@/lib/storage/index.js"

const DEFAULT_CLI_TASK_STORAGE_PATH = path.join(os.homedir(), ".vscode-mock", "global-storage")

async function resolveDefaultCliTaskStoragePath(): Promise<string> {
	try {
		const settings = await loadSettings()
		const vscodeSettings = settings.vscode?.settings as Record<string, unknown> | undefined
		const customStoragePath = vscodeSettings?.customStoragePath
		if (typeof customStoragePath === "string" && customStoragePath.trim()) {
			return customStoragePath.trim()
		}
	} catch {
		// Fall back to default storage if settings cannot be read or parsed.
	}

	return DEFAULT_CLI_TASK_STORAGE_PATH
}

export function filterSessionsForWorkspace(sessions: TaskSessionEntry[], workspacePath: string): TaskSessionEntry[] {
	return sessions
		.filter((session) => typeof session.workspace === "string" && arePathsEqual(session.workspace, workspacePath))
		.sort((a, b) => b.ts - a.ts)
}

export async function readWorkspaceTaskSessions(
	workspacePath: string,
	storagePath?: string,
): Promise<TaskSessionEntry[]> {
	const resolvedStoragePath = storagePath ?? (await resolveDefaultCliTaskStoragePath())
	const sessions = await readTaskSessionsFromStoragePath(resolvedStoragePath)
	return filterSessionsForWorkspace(sessions, workspacePath)
}

export function resolveWorkspaceResumeSessionId(sessions: TaskSessionEntry[], requestedSessionId?: string): string {
	if (requestedSessionId) {
		const hasRequestedSession = sessions.some((session) => session.id === requestedSessionId)
		if (!hasRequestedSession) {
			throw new Error(`Session not found in current workspace: ${requestedSessionId}`)
		}

		return requestedSessionId
	}

	const mostRecentSessionId = sessions[0]?.id
	if (!mostRecentSessionId) {
		throw new Error("No previous tasks found to continue in this workspace.")
	}

	return mostRecentSessionId
}
