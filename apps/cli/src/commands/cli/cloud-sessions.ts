/**
 * `tumble list --cloud`, `tumble list sessions --cloud`, and `tumble search <query>`.
 *
 * Talks to Tumble Code Cloud through the extension's cloud-auth-only activation
 * (`CliCloudAuthApi.listCloudTasks`), so `apps/cli` keeps the monorepo boundary
 * intact and reuses the exact credentials stored by `tumble auth cloud login`.
 */

import { isSafeTaskId } from "@tumble-code/core"
import {
	CLI_RUNTIME_ENV,
	type CliCloudAuthApi,
	type CloudTaskHandoff,
	type CloudTaskListParams,
	type CloudTaskListResponse,
	type CloudTaskSummary,
} from "@tumble-code/types"

import { resolveCloudApiUrl } from "@/lib/auth/cloud-api-url.js"
import { loadSettings as loadCliSettings } from "@/lib/storage/settings.js"
import { formatLocalIso } from "@/lib/utils/time-zone.js"
import type { CliSettings } from "@/types/index.js"
import { activateHeadlessExtension } from "@/commands/auth/headless-extension.js"

const SESSION_SETTLE_TIMEOUT_MS = 15_000
export const MAX_HANDOFF_PROMPT_CHARS = 200_000
const HANDOFF_TRUNCATION_SUFFIX = "\n\n[Handoff briefing truncated due to size limit.]"

export interface CloudSessionsDependencies {
	loadSettings?: () => Promise<CliSettings>
	env?: NodeJS.ProcessEnv
	createCloudAuth?: (options: { cloudApiUrl?: string }) => Promise<CliCloudAuthApi>
	sessionTimeoutMs?: number
	write?: (text: string) => void
}

export interface CloudListOptions {
	format?: string
	limit?: number
	offset?: number
	client?: string
	model?: string
	project?: string
	completed?: boolean
	sort?: CloudTaskListParams["sort"]
	dir?: CloudTaskListParams["dir"]
	includeSubtasks?: boolean
}

function muteConsole(): () => void {
	if (process.env.DEBUG) {
		return () => {}
	}

	const saved = {
		log: console.log,
		info: console.info,
		warn: console.warn,
		debug: console.debug,
		error: console.error,
	}
	console.log = console.info = console.warn = console.debug = console.error = () => {}

	return () => Object.assign(console, saved)
}

async function defaultCreateCloudAuth({ cloudApiUrl }: { cloudApiUrl?: string }): Promise<CliCloudAuthApi> {
	const extension = await activateHeadlessExtension({
		authOnlyEnv: CLI_RUNTIME_ENV.cloudAuthOnly,
		openExternal: async () => false,
		cloudApiUrl,
	})
	const api = extension.api as { getCloudAuth?: () => CliCloudAuthApi } | undefined

	if (!api || typeof api.getCloudAuth !== "function") {
		extension.dispose()
		throw new Error("The installed extension does not support CLI cloud sessions; rebuild or upgrade it.")
	}

	const cloudAuth = api.getCloudAuth()
	return {
		...cloudAuth,
		dispose: () => {
			try {
				cloudAuth.dispose()
			} finally {
				extension.dispose()
			}
		},
	}
}

function parseListFormat(rawFormat: string | undefined): "json" | "text" {
	const format = (rawFormat ?? "json").toLowerCase()
	if (format === "json" || format === "text") {
		return format
	}
	throw new Error(`Invalid format: ${rawFormat}. Must be "json" or "text".`)
}

function formatTitle(title: string): string {
	const compact = title.replace(/\s+/g, " ").trim()
	if (!compact) {
		return "(untitled)"
	}
	return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`
}

function formatTaskLine(task: CloudTaskSummary): string {
	const date = new Date(task.updatedAt)
	const updated = Number.isNaN(date.getTime()) ? task.updatedAt : formatLocalIso(date)
	const cost = task.runCost > 0 ? `$${task.runCost.toFixed(task.runCost < 0.01 ? 4 : 2)}` : "$0.00"
	return `${task.id}\t${updated}\t${task.clientKind}\t${cost}\t${task.grade}\t${formatTitle(task.title)}`
}

function buildParams(options: CloudListOptions, query?: string): CloudTaskListParams {
	const params: CloudTaskListParams = {}
	if (query !== undefined && query.trim() !== "") {
		params.q = query.trim()
	}
	if (options.project !== undefined && options.project.trim() !== "") {
		params.projectId = options.project.trim()
	}
	if (options.model !== undefined && options.model.trim() !== "") {
		params.model = options.model.trim()
	}
	if (options.client !== undefined) {
		if (options.client !== "vscode" && options.client !== "cli") {
			throw new Error(`Invalid client: ${options.client}. Must be "vscode" or "cli".`)
		}
		params.clientKind = options.client
	}
	if (options.completed !== undefined) {
		params.completed = options.completed
	}
	if (options.sort !== undefined) {
		params.sort = options.sort
	}
	if (options.dir !== undefined) {
		params.dir = options.dir
	}
	if (options.includeSubtasks) {
		params.includeSubtasks = true
	}
	if (options.limit !== undefined) {
		if (!Number.isInteger(options.limit) || options.limit < 1) {
			throw new Error(`Invalid limit: ${options.limit}. Must be a positive integer.`)
		}
		params.limit = Math.min(100, options.limit)
	}
	if (options.offset !== undefined) {
		if (!Number.isInteger(options.offset) || options.offset < 0) {
			throw new Error(`Invalid offset: ${options.offset}. Must be a non-negative integer.`)
		}
		params.offset = options.offset
	}
	return params
}

export async function fetchCloudSessions(
	params: CloudTaskListParams = {},
	dependencies: CloudSessionsDependencies = {},
): Promise<CloudTaskListResponse> {
	const resolution = resolveCloudApiUrl(
		await (dependencies.loadSettings ?? loadCliSettings)(),
		dependencies.env ?? process.env,
	)

	if (!resolution.ok) {
		throw new Error(resolution.message)
	}

	const restoreConsole = muteConsole()
	let api: CliCloudAuthApi | undefined

	try {
		api = await (dependencies.createCloudAuth ?? defaultCreateCloudAuth)({
			cloudApiUrl: resolution.source === "settings" ? resolution.url : undefined,
		})

		const status = await api.waitForSettledSession(dependencies.sessionTimeoutMs ?? SESSION_SETTLE_TIMEOUT_MS)
		if (!status.authenticated) {
			throw new Error(`Not signed in to Tumble Code Cloud (${status.cloudApiUrl}). Run: tumble auth cloud login`)
		}

		if (typeof api.listCloudTasks !== "function") {
			throw new Error("The installed extension does not support cloud session listing; rebuild or upgrade it.")
		}

		return await api.listCloudTasks(params)
	} finally {
		try {
			api?.dispose()
		} finally {
			restoreConsole()
		}
	}
}

export async function listCloudSessions(
	options: CloudListOptions = {},
	dependencies: CloudSessionsDependencies = {},
): Promise<void> {
	const format = parseListFormat(options.format)
	const write = dependencies.write ?? ((text: string) => void process.stdout.write(text))
	const response = await fetchCloudSessions(buildParams(options), dependencies)

	if (format === "json") {
		write(JSON.stringify(response, null, 2) + "\n")
		return
	}

	for (const task of response.tasks) {
		write(formatTaskLine(task) + "\n")
	}
}

export async function searchCloudSessions(
	query: string,
	options: CloudListOptions = {},
	dependencies: CloudSessionsDependencies = {},
): Promise<void> {
	const trimmed = query.trim()
	if (!trimmed) {
		throw new Error("Search query must not be empty.")
	}
	const format = parseListFormat(options.format)
	const write = dependencies.write ?? ((text: string) => void process.stdout.write(text))
	const response = await fetchCloudSessions(buildParams(options, trimmed), dependencies)

	if (format === "json") {
		write(JSON.stringify(response, null, 2) + "\n")
		return
	}

	for (const task of response.tasks) {
		write(formatTaskLine(task) + "\n")
	}
}

export function buildCloudHandoffPrompt(
	handoff: Pick<CloudTaskHandoff, "taskId" | "title" | "handoffMarkdown" | "messages">,
	maxChars: number = MAX_HANDOFF_PROMPT_CHARS,
): string {
	const parts = [
		`Continue this cloud session ("${handoff.title}", id: ${handoff.taskId}).`,
		"",
		handoff.handoffMarkdown,
	]
	if (handoff.messages && handoff.messages.length > 0) {
		parts.push("", "## Conversation excerpt", "")
		for (const msg of handoff.messages) {
			const label = msg.role === "user" ? "User" : "Assistant"
			parts.push(`**${label}:**\n${msg.text}`, "")
		}
	}
	const full = parts.join("\n").trimEnd()
	if (full.length <= maxChars) {
		return full
	}
	if (maxChars <= HANDOFF_TRUNCATION_SUFFIX.length) {
		return full.slice(0, Math.max(0, maxChars))
	}
	return `${full.slice(0, maxChars - HANDOFF_TRUNCATION_SUFFIX.length)}${HANDOFF_TRUNCATION_SUFFIX}`
}

export async function fetchCloudTaskHandoff(
	taskId: string,
	dependencies: CloudSessionsDependencies = {},
): Promise<CloudTaskHandoff> {
	const trimmed = taskId.trim()
	if (!isSafeTaskId(trimmed)) {
		throw new Error(`Invalid cloud task ID: "${taskId}".`)
	}

	const resolution = resolveCloudApiUrl(
		await (dependencies.loadSettings ?? loadCliSettings)(),
		dependencies.env ?? process.env,
	)

	if (!resolution.ok) {
		throw new Error(resolution.message)
	}

	const restoreConsole = muteConsole()
	let api: CliCloudAuthApi | undefined

	try {
		api = await (dependencies.createCloudAuth ?? defaultCreateCloudAuth)({
			cloudApiUrl: resolution.source === "settings" ? resolution.url : undefined,
		})

		const status = await api.waitForSettledSession(dependencies.sessionTimeoutMs ?? SESSION_SETTLE_TIMEOUT_MS)
		if (!status.authenticated) {
			throw new Error(`Not signed in to Tumble Code Cloud (${status.cloudApiUrl}). Run: tumble auth cloud login`)
		}

		if (typeof api.getCloudTaskHandoff !== "function") {
			throw new Error("The installed extension does not support cloud session handoff; rebuild or upgrade it.")
		}

		return await api.getCloudTaskHandoff(trimmed, { includeMessages: true })
	} finally {
		try {
			api?.dispose()
		} finally {
			restoreConsole()
		}
	}
}
