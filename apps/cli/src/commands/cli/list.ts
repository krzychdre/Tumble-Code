import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

import pWaitFor from "p-wait-for"

import type { TaskSessionEntry } from "@tumble-code/core/cli"
import type { Command, WebviewMessage } from "@tumble-code/types"

import { ExtensionHost, type ExtensionHostOptions } from "@/agent/index.js"
import { readWorkspaceTaskSessions } from "@/lib/task-history/index.js"
import { loadSettings, resolveMcpSettingsPath } from "@/lib/storage/index.js"
import { getDefaultExtensionPath } from "@/lib/utils/extension.js"
import { isRecord } from "@/lib/utils/guards.js"
import { readProfiles, summarizeProviderSettings } from "@/lib/utils/provider-config.js"
import { formatLocalIso } from "@/lib/utils/time-zone.js"
import { listCloudSessions } from "./cloud-sessions.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const REQUEST_TIMEOUT_MS = 10_000

type ListFormat = "json" | "text"

type BaseListOptions = {
	workspace?: string
	extension?: string
	format?: string
	debug?: boolean
}

type CommandLike = Pick<Command, "name" | "source" | "filePath" | "description" | "argumentHint">
type ModeLike = { slug: string; name: string }
type SessionLike = TaskSessionEntry
type ListHostOptions = { ephemeral: boolean }

/** Public, secret-free summary of a provider profile. */
export interface ListedProfile {
	name: string
	provider: string | undefined
	model: string | undefined
	active: boolean
	modes: string[]
}

export function parseFormat(rawFormat: string | undefined): ListFormat {
	const format = (rawFormat ?? "json").toLowerCase()
	if (format === "json" || format === "text") {
		return format
	}

	throw new Error(`Invalid format: ${rawFormat}. Must be "json" or "text".`)
}

function resolveWorkspacePath(workspace: string | undefined): string {
	const resolved = workspace ? path.resolve(workspace) : process.cwd()

	if (!fs.existsSync(resolved)) {
		throw new Error(`Workspace path does not exist: ${resolved}`)
	}

	return resolved
}

function resolveExtensionPath(extension: string | undefined): string {
	const resolved = path.resolve(extension || getDefaultExtensionPath(__dirname))

	if (!fs.existsSync(path.join(resolved, "extension.js"))) {
		throw new Error(`Extension bundle not found at: ${resolved}`)
	}

	return resolved
}

function outputJson(data: unknown): void {
	process.stdout.write(JSON.stringify(data, null, 2) + "\n")
}

function outputCommandsText(commands: CommandLike[]): void {
	for (const command of commands) {
		const description = command.description ? ` - ${command.description}` : ""
		process.stdout.write(`/${command.name} (${command.source})${description}\n`)
	}
}

function outputModesText(modes: ModeLike[]): void {
	for (const mode of modes) {
		process.stdout.write(`${mode.slug}\t${mode.name}\n`)
	}
}

function formatSessionTitle(task: string): string {
	const compact = task.replace(/\s+/g, " ").trim()

	if (!compact) {
		return "(untitled)"
	}

	return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`
}

function outputSessionsText(sessions: SessionLike[]): void {
	for (const session of sessions) {
		const startedAt = Number.isFinite(session.ts) ? formatLocalIso(new Date(session.ts)) : "unknown-time"
		process.stdout.write(`${session.id}\t${startedAt}\t${formatSessionTitle(session.task)}\n`)
	}
}

function outputProfilesText(profiles: ListedProfile[]): void {
	for (const profile of profiles) {
		const marker = profile.active ? "*" : " "
		const details = [profile.provider ?? "(none)", profile.model].filter(Boolean).join(" ")
		const modeText = profile.modes.length > 0 ? `\t[${profile.modes.join(", ")}]` : ""
		process.stdout.write(`${marker} ${profile.name}\t${details}${modeText}\n`)
	}
}

async function createListHost(options: BaseListOptions, hostOptions: ListHostOptions): Promise<ExtensionHost> {
	const workspacePath = resolveWorkspacePath(options.workspace)
	const extensionPath = resolveExtensionPath(options.extension)
	// The same global MCP file as a run uses. A settings file that does not
	// parse must not break a listing, so it falls back to the default file.
	const { mcpSettingsPath } = await loadSettings().catch(() => ({ mcpSettingsPath: undefined }))

	// No session starts: a listing runs no model.
	const extensionHostOptions: ExtensionHostOptions = {
		mode: "code",
		workspacePath,
		extensionPath,
		mcpSettingsPath: resolveMcpSettingsPath(mcpSettingsPath),
		nonInteractive: true,
		ephemeral: hostOptions.ephemeral,
		debug: options.debug ?? false,
		exitOnError: false,
		disableOutput: true,
	}

	const host = new ExtensionHost(extensionHostOptions)

	await host.activate()

	// Best effort wait; mode/commands requests can still succeed without this.
	await pWaitFor(() => host.client.isInitialized(), {
		interval: 25,
		timeout: 2_000,
	}).catch(() => undefined)

	return host
}

/**
 * Send a request to the extension and wait for a matching response message.
 * Returns `undefined` from `extract` to skip non-matching messages, or the
 * parsed value to resolve the promise.
 */
function requestFromExtension<T>(
	host: ExtensionHost,
	requestType: WebviewMessage["type"],
	extract: (message: Record<string, unknown>) => T | undefined,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false

		const cleanup = () => {
			clearTimeout(timeoutId)
			host.off("extensionWebviewMessage", onMessage)
			offError()
		}

		const finish = (fn: () => void) => {
			if (settled) return
			settled = true
			cleanup()
			fn()
		}

		const onMessage = (message: unknown) => {
			if (!isRecord(message)) {
				return
			}

			let result: T | undefined
			try {
				result = extract(message)
			} catch (error) {
				finish(() => reject(error instanceof Error ? error : new Error(String(error))))
				return
			}

			if (result !== undefined) {
				finish(() => resolve(result))
			}
		}

		const offError = host.client.on("error", (error) => {
			finish(() => reject(error))
		})

		const timeoutId = setTimeout(() => {
			finish(() =>
				reject(new Error(`Timed out waiting for ${requestType} response after ${REQUEST_TIMEOUT_MS}ms`)),
			)
		}, REQUEST_TIMEOUT_MS)

		host.on("extensionWebviewMessage", onMessage)
		host.sendToExtension({ type: requestType })
	})
}

function requestCommands(host: ExtensionHost): Promise<CommandLike[]> {
	return requestFromExtension(host, "requestCommands", (message) => {
		if (message.type !== "commands") {
			return undefined
		}
		return Array.isArray(message.commands) ? (message.commands as CommandLike[]) : []
	})
}

function requestModes(host: ExtensionHost): Promise<ModeLike[]> {
	return requestFromExtension(host, "requestModes", (message) => {
		if (message.type !== "modes") {
			return undefined
		}
		return Array.isArray(message.modes) ? (message.modes as ModeLike[]) : []
	})
}

async function withHostAndSignalHandlers<T>(
	options: BaseListOptions,
	hostOptions: ListHostOptions,
	fn: (host: ExtensionHost) => Promise<T>,
): Promise<T> {
	let host: ExtensionHost | undefined
	let shuttingDown = false

	const shutdown = async (exitCode: number) => {
		if (shuttingDown) {
			return
		}
		shuttingDown = true
		try {
			await host?.dispose()
		} finally {
			process.exit(exitCode)
		}
	}

	const onSigint = () => void shutdown(130)
	const onSigterm = () => void shutdown(143)

	process.on("SIGINT", onSigint)
	process.on("SIGTERM", onSigterm)

	try {
		host = await createListHost(options, hostOptions)
		return await fn(host)
	} finally {
		process.off("SIGINT", onSigint)
		process.off("SIGTERM", onSigterm)
		await host?.dispose()
	}
}

export async function listCommands(options: BaseListOptions): Promise<void> {
	const format = parseFormat(options.format)

	await withHostAndSignalHandlers(options, { ephemeral: true }, async (host) => {
		const commands = await requestCommands(host)

		if (format === "json") {
			outputJson({ commands })
			return
		}

		outputCommandsText(commands)
	})
}

export async function listModes(options: BaseListOptions): Promise<void> {
	const format = parseFormat(options.format)

	await withHostAndSignalHandlers(options, { ephemeral: true }, async (host) => {
		const modes = await requestModes(host)

		if (format === "json") {
			outputJson({ modes })
			return
		}

		outputModesText(modes)
	})
}

export async function listSessions(
	options: BaseListOptions & { cloud?: boolean; limit?: number; offset?: number },
): Promise<void> {
	if (options.cloud) {
		await listCloudSessions({
			format: options.format,
			limit: options.limit,
			offset: options.offset,
		})
		return
	}
	const format = parseFormat(options.format)
	const workspacePath = resolveWorkspacePath(options.workspace)
	const sessions = await readWorkspaceTaskSessions(workspacePath)

	if (format === "json") {
		outputJson({ workspace: workspacePath, sessions })
		return
	}

	outputSessionsText(sessions)
}

export async function listProfiles(options: Pick<BaseListOptions, "format">): Promise<void> {
	const format = parseFormat(options.format)
	const settings = await loadSettings()
	const parsed = readProfiles(settings.profiles)

	const modesByProfile = new Map<string, string[]>()
	for (const [mode, profileName] of Object.entries(parsed.modes)) {
		const existing = modesByProfile.get(profileName)
		if (existing) {
			existing.push(mode)
		} else {
			modesByProfile.set(profileName, [mode])
		}
	}

	// Strictly allow-list non-secret display fields only: never expose raw
	// settings, API keys, tokens, or custom headers.
	const profiles: ListedProfile[] = parsed.list.map(({ name, settings: profileSettings }) => {
		const summary = summarizeProviderSettings(profileSettings)
		const rawProvider = typeof profileSettings.apiProvider === "string" ? profileSettings.apiProvider : undefined
		const boundModes = (modesByProfile.get(name) ?? []).slice().sort()
		return {
			name,
			provider: summary?.provider ?? rawProvider,
			model: summary?.model,
			active: name === parsed.current,
			modes: boundModes,
		}
	})

	if (format === "json") {
		outputJson({
			current: parsed.current || null,
			modes: parsed.modes,
			profiles,
		})
		return
	}

	outputProfilesText(profiles)
}
