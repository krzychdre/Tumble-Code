// Parallel subagent panel: live tail, cancel, mid-run guidance, and worktree actions.

import { execFile } from "child_process"
import * as os from "os"
import * as path from "path"
import { promisify } from "util"
import * as vscode from "vscode"

import { worktreeService } from "@tumble-code/core"
import type { ClineMessage, SubagentSummary } from "@tumble-code/types"

import { GlobalFileNames } from "../../../shared/globalFileNames"
import { fileExistsAtPath } from "../../../utils/fs"
import { logger } from "../../../utils/logging"
import { getStorageBasePath } from "../../../utils/storage"
import { readTaskMessages } from "../../task-persistence"
import { isSafeSubagentTaskId, loadSubagentTranscript } from "../../task-persistence/subagentSummariesStore"

import type { HandlerContext } from "./context"
import type { DomainHandlerMap } from "./types"

const execFileAsync = promisify(execFile)

/** Only accept branches generated for parallel subagents, without ref-injection chars. */
function isSafeSubagentBranch(branch: string | undefined): branch is string {
	return (
		typeof branch === "string" &&
		branch.startsWith("worktree/parallel-") &&
		!branch.includes("..") &&
		// eslint-disable-next-line no-control-regex
		!/[\s~^:?*[\\\x00-\x1f]/.test(branch)
	)
}

/** Only accept worktree paths that stay inside `~/.roo/worktrees`. */
export function isSafeSubagentWorktreePath(worktreePath: string | undefined): worktreePath is string {
	if (!worktreePath || !path.isAbsolute(worktreePath)) {
		return false
	}
	const root = path.resolve(os.homedir(), ".roo", "worktrees")
	const resolved = path.resolve(worktreePath)
	const rel = path.relative(root, resolved)
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

async function runGit(cwd: string, args: string[], input?: string): Promise<string> {
	if (input === undefined) {
		const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 })
		return stdout
	}
	return new Promise<string>((resolve, reject) => {
		const child = execFile("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) {
				reject(new Error(stderr?.trim() || err.message))
			} else {
				resolve(stdout)
			}
		})
		child.stdin?.end(input)
	})
}

function getSubagentWorktreeTarget(
	ctx: HandlerContext,
	taskId: string | undefined,
): { summary: SubagentSummary; worktreePath: string; branch?: string; cwd: string } | undefined {
	if (!taskId || !isSafeSubagentTaskId(taskId)) {
		logger.debug(`[subagents] worktree action rejected unsafe task id "${taskId}"`)
		return undefined
	}
	const summary = ctx.provider.subagentRegistry.get(taskId)
	if (!summary?.worktreePath || !isSafeSubagentWorktreePath(summary.worktreePath)) {
		logger.debug(`[subagents] worktree action rejected path "${summary?.worktreePath}" for "${taskId}"`)
		return undefined
	}
	if (summary.worktreeBranch && !isSafeSubagentBranch(summary.worktreeBranch)) {
		logger.debug(`[subagents] worktree action rejected branch "${summary.worktreeBranch}" for "${taskId}"`)
		return undefined
	}
	return {
		summary,
		worktreePath: path.resolve(summary.worktreePath),
		branch: summary.worktreeBranch,
		cwd: ctx.provider.cwd,
	}
}

/**
 * A finished subagent's messages: its own task directory first (kept since
 * subagents write a history item), else the copy older runs kept under the
 * parent (`tasks/<parent>/subagents/<child>.json`). Existence is checked
 * without `getTaskDirectoryPath`, whose mkdir would leave an empty task
 * directory behind for every old run the user expands.
 */
async function loadFinishedSubagentMessages(ctx: HandlerContext, subagentTaskId: string): Promise<ClineMessage[]> {
	const { provider } = ctx
	const basePath = await getStorageBasePath(provider.globalStoragePath)
	if (await fileExistsAtPath(path.join(basePath, "tasks", subagentTaskId, GlobalFileNames.uiMessages))) {
		return readTaskMessages({ taskId: subagentTaskId, globalStoragePath: provider.globalStoragePath })
	}
	const parentTaskId = provider.subagentRegistry.get(subagentTaskId)?.parentTaskId
	return parentTaskId ? loadSubagentTranscript(provider.globalStoragePath, parentTaskId, subagentTaskId) : []
}

export const subagentsHandlers: DomainHandlerMap<"subagents"> = {
	subscribeSubagentMessages: async (ctx, message) => {
		const { provider } = ctx
		// Open a live tail on a parallel subagent: mark it watched (so
		// TaskMessageLog streams its subsequent messages) and send a snapshot
		// of everything said so far. A finished child is no longer live: its
		// messages are read from storage. A queued placeholder, or a child
		// from a fan-out older than the transcripts, yields an empty snapshot
		// and the panel falls back to the summary's finalMessage.
		const subagentTaskId = message.taskId
		if (subagentTaskId) {
			// The id comes from the webview and names a directory: a value
			// with a path separator or ".." must not read outside "tasks".
			if (!isSafeSubagentTaskId(subagentTaskId)) {
				logger.debug(`[subagents] subscribe: rejected task id "${subagentTaskId}"`)
				return
			}
			provider.subagentRegistry.watch(subagentTaskId)
			const subagentTask = provider.getBackgroundTask(subagentTaskId)
			const subagentMessages = subagentTask
				? [...subagentTask.clineMessages]
				: await loadFinishedSubagentMessages(ctx, subagentTaskId)
			await provider.postMessageToWebview({
				type: "subagentMessages",
				sourceTaskId: subagentTaskId,
				subagentMessages,
			})
		}
	},

	unsubscribeSubagentMessages: (ctx, message) => {
		const { provider } = ctx
		if (message.taskId) {
			provider.subagentRegistry.unwatch(message.taskId)
		}
	},

	cancelSubagent: (ctx, message) => {
		if (message.taskId) {
			ctx.provider.cancelSubagent(message.taskId)
		}
	},

	queueSubagentMessage: (ctx, message) => {
		const { provider } = ctx
		{
			// Mid-run guidance for a subagent: enqueue into the child's own
			// message queue - TaskAskSay drains it at the next ask boundary
			// (an already-pending followup consumes it immediately).
			const subagentTask = message.taskId ? provider.getBackgroundTask(message.taskId) : undefined
			if (subagentTask && message.text) {
				subagentTask.messageQueueService.addMessage(message.text)
			}
		}
	},

	subagentWorktreeDiff: async (ctx, message) => {
		const target = getSubagentWorktreeTarget(ctx, message.taskId)
		if (!target) {
			return
		}
		const { worktreePath, branch, cwd } = target
		try {
			const parts: string[] = []
			if (branch && (await worktreeService.branchHasCommits(cwd, branch))) {
				let baseRef = "HEAD"
				try {
					baseRef = (await runGit(cwd, ["merge-base", "HEAD", branch])).trim() || "HEAD"
				} catch {
					// Fallback to HEAD when merge-base cannot be computed.
				}
				const commitDiff = await runGit(cwd, ["diff", `${baseRef}...${branch}`])
				if (commitDiff.trim()) {
					parts.push(`# Branch commits (${branch})\n${commitDiff}`)
				}
			}
			if (await fileExistsAtPath(worktreePath)) {
				const uncommitted = await runGit(worktreePath, ["diff", "HEAD"])
				if (uncommitted.trim()) {
					parts.push(`# Uncommitted changes\n${uncommitted}`)
				}
				const status = (await runGit(worktreePath, ["status", "--porcelain"])).trim()
				const untracked = status
					.split("\n")
					.filter((line) => line.startsWith("?? "))
					.map((line) => line.slice(3))
				if (untracked.length > 0) {
					parts.push(`# Untracked files\n${untracked.join("\n")}\n`)
				}
			}
			if (parts.length === 0) {
				await vscode.window.showInformationMessage("No changes found in the subagent worktree.")
				return
			}
			const doc = await vscode.workspace.openTextDocument({ content: parts.join("\n"), language: "diff" })
			await vscode.window.showTextDocument(doc, { preview: true })
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			logger.warn(`[subagents] failed to open worktree diff: ${detail}`)
			await vscode.window.showErrorMessage(`Failed to show subagent worktree diff: ${detail}`)
		}
	},

	subagentWorktreeApply: async (ctx, message) => {
		const target = getSubagentWorktreeTarget(ctx, message.taskId)
		if (!target) {
			return
		}
		const { worktreePath, branch, cwd } = target
		try {
			if (!(await worktreeService.checkGitRepo(cwd))) {
				await vscode.window.showErrorMessage("Current workspace is not a git repository.")
				return
			}
			let applied = false
			if (branch && (await worktreeService.branchHasCommits(cwd, branch))) {
				await runGit(cwd, ["merge", "--no-edit", "--", branch])
				applied = true
			}
			if ((await fileExistsAtPath(worktreePath)) && (await worktreeService.hasUncommittedChanges(worktreePath))) {
				const patch = await runGit(worktreePath, ["diff", "--binary", "HEAD"])
				if (patch.trim()) {
					await runGit(cwd, ["apply", "--3way"], patch)
					applied = true
				}
			}
			if (!applied) {
				await vscode.window.showInformationMessage("No changes to apply from the subagent worktree.")
				return
			}
			await vscode.window.showInformationMessage(
				branch ? `Applied changes from subagent branch ${branch}.` : "Applied changes from subagent worktree.",
			)
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			logger.warn(`[subagents] failed to apply worktree changes: ${detail}`)
			await vscode.window.showErrorMessage(`Failed to apply subagent worktree changes: ${detail}`)
		}
	},

	subagentWorktreeDiscard: async (ctx, message) => {
		const target = getSubagentWorktreeTarget(ctx, message.taskId)
		if (!target || !message.taskId) {
			return
		}
		const { worktreePath, branch, cwd } = target
		try {
			const exists = await fileExistsAtPath(worktreePath)
			if (exists) {
				await worktreeService.unlockWorktree(cwd, worktreePath).catch(() => undefined)
				const removed = await worktreeService.deleteWorktree(cwd, worktreePath, true)
				if (!removed.success) {
					await vscode.window.showErrorMessage(
						`Failed to discard subagent worktree: ${removed.message || "unknown error"}`,
					)
					return
				}
			}
			if (branch && (await worktreeService.checkGitRepo(cwd))) {
				await runGit(cwd, ["branch", "-D", "--", branch]).catch(() => undefined)
			}
			ctx.provider.subagentRegistry.update(message.taskId, {
				worktreePath: undefined,
				worktreeBranch: undefined,
			})
			await vscode.window.showInformationMessage("Discarded subagent worktree.")
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			logger.warn(`[subagents] failed to discard worktree: ${detail}`)
			await vscode.window.showErrorMessage(`Failed to discard subagent worktree: ${detail}`)
		}
	},
}
