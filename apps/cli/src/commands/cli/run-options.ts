import fs from "fs"

import type { ProviderSettings } from "@tumble-code/types"

import { getOpenAiCodexAuthStatus } from "@/commands/auth/openai-codex.js"
import { findProfileProblem } from "@/lib/utils/provider-config.js"
import { MAX_COMMAND_EXECUTION_TIMEOUT_SECONDS } from "@/types/index.js"

/**
 * A command execution timeout as whole seconds, or undefined when the value is
 * not one. Strict on purpose: the extension turns "10m" into NaN and "" into
 * 0, and both silently remove the limit.
 */
export function parseCommandExecutionTimeout(value: unknown): number | undefined {
	const seconds = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value

	return typeof seconds === "number" &&
		Number.isInteger(seconds) &&
		seconds >= 0 &&
		seconds <= MAX_COMMAND_EXECUTION_TIMEOUT_SECONDS
		? seconds
		: undefined
}

/**
 * What stops the session from starting on `settings`: the profile check /model
 * makes too, then the Codex sign-in. Returns the lines to print (the first
 * becomes the error line), or undefined when it can run.
 */
export async function findStartProblem(
	settings: ProviderSettings,
	label: string,
	{ ephemeral }: { ephemeral: boolean },
): Promise<string[] | undefined> {
	const problem = findProfileProblem(settings, label)
	if (problem || settings.apiProvider !== "openai-codex") {
		return problem
	}

	if (ephemeral) {
		return [
			"--ephemeral cannot be used with the openai-codex provider.",
			"Run `tumble auth codex login`, then retry without --ephemeral.",
		]
	}

	const authStatus = await getOpenAiCodexAuthStatus({ quiet: true })
	return authStatus.authenticated
		? undefined
		: ["OpenAI Codex is not authenticated.", "Run `tumble auth codex login`, then retry."]
}

/**
 * Whether stdin is a FIFO or a regular file. A pipe or a redirection is fed
 * until EOF, so its content is read to the end.
 */
export function isStdinPipeOrFile(): boolean {
	try {
		const stats = fs.fstatSync(process.stdin.fd)
		return stats.isFIFO() || stats.isFile()
	} catch {
		return false
	}
}

/**
 * Read piped stdin when `--print` runs non-interactively. Resolves immediately
 * with `""` when stdin is a TTY, already ended, destroyed, or unreadable.
 * When `idleTimeoutMs` is set, resolves with `""` if no chunk arrives before
 * the timeout (used when a prompt argument is already set and stdin is neither
 * a FIFO nor a regular file).
 */
export async function readPipedStdin(
	stdin: NodeJS.ReadableStream & {
		isTTY?: boolean
		destroyed?: boolean
		readableEnded?: boolean
		readable?: boolean
	} = process.stdin,
	options: { idleTimeoutMs?: number } = {},
): Promise<string> {
	if (stdin.isTTY || stdin.destroyed || stdin.readableEnded || stdin.readable === false) {
		return ""
	}

	return new Promise<string>((resolve) => {
		const chunks: Buffer[] = []
		let settled = false
		let hasData = false
		let timer: ReturnType<typeof setTimeout> | undefined

		const cleanup = () => {
			if (timer) {
				clearTimeout(timer)
				timer = undefined
			}
			stdin.off("data", onData)
			stdin.off("end", onEnd)
			stdin.off("close", onEnd)
			stdin.off("error", onEnd)
		}

		const finish = (value: string) => {
			if (settled) return
			settled = true
			cleanup()
			resolve(value)
		}

		const onData = (chunk: Buffer | string) => {
			hasData = true
			if (timer) {
				clearTimeout(timer)
				timer = undefined
			}
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf-8"))
		}

		const onEnd = () => {
			finish(Buffer.concat(chunks).toString("utf-8"))
		}

		stdin.on("data", onData)
		stdin.once("end", onEnd)
		stdin.once("close", onEnd)
		stdin.once("error", onEnd)

		if (options.idleTimeoutMs !== undefined && options.idleTimeoutMs >= 0) {
			timer = setTimeout(() => {
				if (!hasData) {
					finish("")
				}
			}, options.idleTimeoutMs)
			timer.unref?.()
		}
	})
}

/** Combine an optional prompt argument with piped stdin content. */
export function combinePromptAndStdin(prompt: string | undefined, stdinContent: string): string | undefined {
	const trimmedStdin = stdinContent.trim()
	if (!trimmedStdin) {
		return prompt
	}
	return prompt ? `${prompt}\n\n${trimmedStdin}` : trimmedStdin
}
