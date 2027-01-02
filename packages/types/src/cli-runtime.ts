import type { CloudTaskHandoff, CloudTaskHandoffParams, CloudTaskListParams, CloudTaskListResponse } from "./cloud.js"
import type { ClientKind } from "./telemetry.js"

/**
 * CLI runtime contract.
 *
 * The CLI (apps/cli) does not talk to the extension over a network or an IPC
 * channel. It loads the built extension bundle (src/dist/extension.js) into its
 * own Node process, hands it a fake `vscode` module (packages/vscode-shim) and
 * then calls `activate()`. The two sides agree on a small set of process-wide
 * names, and this module is the one place that spells them:
 *
 * 1. Environment variables (`CLI_RUNTIME_ENV`), read with `readCliRuntimeEnv`:
 *    - `ROO_CLI_RUNTIME`: set to "1" by the CLI `ExtensionHost` constructor.
 *      The extension uses it to switch on CLI-only behavior (no sticky profile
 *      restore from history, no agent-chosen command timeout).
 *    - `ROO_CLI_CODEX_AUTH_ONLY`: set to "1" by `roo auth openai-codex` around a
 *      headless `activate()`; the extension then only initializes the OpenAI
 *      Codex OAuth manager and returns early.
 *    - `ROO_CLI_CLOUD_AUTH_ONLY`: set to "1" by `tumble auth cloud` around a
 *      headless `activate()`; the extension then only starts the cloud
 *      service and returns a `CliCloudAuthApi` (see below).
 *    - `TUMBLE_CODE_API_URL`: the cloud API base URL; self-hosted setups point
 *      it at their own server. Both sides read it from the environment.
 *    - `ROO_MCP_SETTINGS_PATH`: set by the CLI `ExtensionHost` to the global MCP
 *      servers file (default `~/.roo/mcp.json`), read by the extension instead
 *      of `<globalStorage>/settings/mcp_settings.json`.
 *    - `ROO_CLI_VERSION`: set by the CLI `ExtensionHost` to the CLI package
 *      version; the extension sends it as `clientVersion` with telemetry,
 *      error reports and LLM exchanges.
 *    - `ROO_CLI_DISPLAY`: set by the CLI `ExtensionHost` for the terminal UI
 *      only: `images` when the terminal draws images (kitty, iTerm2 or sixel),
 *      `text` when it does not. The system prompt then tells the model how its
 *      Markdown images and Mermaid blocks reach the user. Print and JSON runs
 *      leave it unset: they draw nothing.
 *    - `ROO_CLI_ROOT`, `ROO_EXTENSION_PATH`, `ROO_RIPGREP_PATH`: set by the
 *      release launcher that apps/cli/scripts/build.sh writes; they point at
 *      the unpacked CLI, its extension bundle and its ripgrep binary. Without
 *      the launcher the CLI `ExtensionHost` sets `ROO_RIPGREP_PATH` to the
 *      binary of the @vscode/ripgrep platform package.
 *
 * 2. `globalThis` slots (`CLI_RUNTIME_GLOBAL_SLOTS`), written with
 *    `setCliRuntimeGlobals` and removed with `clearCliRuntimeGlobals`:
 *    - `vscode`: the shim's `vscode` API object for the running extension.
 *    - `__extensionHost`: the CLI `ExtensionHost`, which the shim's WindowAPI
 *      uses to forward webview messages (`CliExtensionHostSlot`).
 *
 * The shim (packages/vscode-shim) still reads the two slots by their literal
 * names because it does not depend on this package; the names here must stay
 * equal to what it reads. See docs/architecture.md for the wider map.
 */

/** Environment variables shared by the CLI and the extension it hosts. */
export const CLI_RUNTIME_ENV = {
	runtime: "ROO_CLI_RUNTIME",
	codexAuthOnly: "ROO_CLI_CODEX_AUTH_ONLY",
	cloudAuthOnly: "ROO_CLI_CLOUD_AUTH_ONLY",
	cloudApiUrl: "TUMBLE_CODE_API_URL",
	mcpSettingsPath: "ROO_MCP_SETTINGS_PATH",
	cliVersion: "ROO_CLI_VERSION",
	display: "ROO_CLI_DISPLAY",
	cliRoot: "ROO_CLI_ROOT",
	extensionPath: "ROO_EXTENSION_PATH",
	ripgrepPath: "ROO_RIPGREP_PATH",
} as const

export type CliRuntimeEnvName = (typeof CLI_RUNTIME_ENV)[keyof typeof CLI_RUNTIME_ENV]

/** What the terminal UI shows of a reply: images and diagrams, or diagrams drawn in characters only. */
export type CliDisplay = "images" | "text"

/** The parsed view of `CLI_RUNTIME_ENV`; an unset or empty variable is `undefined`. */
export interface CliRuntimeEnv {
	/** The process is the CLI (`ROO_CLI_RUNTIME === "1"`). */
	isCliRuntime: boolean
	/** Activate only the OpenAI Codex OAuth manager (`ROO_CLI_CODEX_AUTH_ONLY === "1"`). */
	codexAuthOnly: boolean
	/** Activate only the cloud sign-in (`ROO_CLI_CLOUD_AUTH_ONLY === "1"`). */
	cloudAuthOnly: boolean
	/** Cloud API base URL: `TUMBLE_CODE_API_URL`. */
	cloudApiUrl: string | undefined
	/** Global MCP settings file override, trimmed. */
	mcpSettingsPath: string | undefined
	/** Version of the CLI package hosting the extension. */
	cliVersion: string | undefined
	/** What the CLI's terminal UI can show; undefined outside it (`ROO_CLI_DISPLAY`). */
	display: CliDisplay | undefined
	/** Root of the unpacked CLI release. */
	cliRoot: string | undefined
	/** Directory holding the extension bundle (`extension.js`). */
	extensionPath: string | undefined
	/** Absolute path of the ripgrep binary shipped with the CLI. */
	ripgrepPath: string | undefined
}

/**
 * Reads the contract variables from `env` (pass `process.env`; this package has
 * no Node typings, so it does not reach for `process` itself).
 */
export function readCliRuntimeEnv(env: Readonly<Record<string, string | undefined>>): CliRuntimeEnv {
	const text = (name: CliRuntimeEnvName) => env[name] || undefined

	return {
		isCliRuntime: env[CLI_RUNTIME_ENV.runtime] === "1",
		codexAuthOnly: env[CLI_RUNTIME_ENV.codexAuthOnly] === "1",
		cloudAuthOnly: env[CLI_RUNTIME_ENV.cloudAuthOnly] === "1",
		cloudApiUrl: text(CLI_RUNTIME_ENV.cloudApiUrl),
		mcpSettingsPath: env[CLI_RUNTIME_ENV.mcpSettingsPath]?.trim() || undefined,
		cliVersion: text(CLI_RUNTIME_ENV.cliVersion),
		display: parseCliDisplay(env[CLI_RUNTIME_ENV.display]),
		cliRoot: text(CLI_RUNTIME_ENV.cliRoot),
		extensionPath: text(CLI_RUNTIME_ENV.extensionPath),
		ripgrepPath: text(CLI_RUNTIME_ENV.ripgrepPath),
	}
}

/** Which client hosts this extension bundle: the CLI runs it on the vscode shim. */
export function clientKindOf(env: Readonly<Record<string, string | undefined>>): ClientKind {
	return readCliRuntimeEnv(env).isCliRuntime ? "cli" : "vscode"
}

/** `ROO_CLI_DISPLAY` as a `CliDisplay`; any other value counts as unset. */
export function parseCliDisplay(value: string | undefined): CliDisplay | undefined {
	return value === "images" || value === "text" ? value : undefined
}

/** Names of the `globalThis` slots the CLI fills before loading the extension. */
export const CLI_RUNTIME_GLOBAL_SLOTS = {
	vscode: "vscode",
	extensionHost: "__extensionHost",
} as const

/**
 * What the shim's WindowAPI calls on `globalThis.__extensionHost`. It mirrors
 * `IExtensionHost` in packages/vscode-shim with the payloads left open, so this
 * package does not depend on the shim.
 */
export interface CliExtensionHostSlot {
	registerWebviewProvider(viewId: string, provider: unknown): void
	unregisterWebviewProvider(viewId: string): void
	isInInitialSetup(): boolean
	markWebviewReady(): void
	emit(event: "extensionWebviewMessage", message: unknown): boolean
	on(event: "webviewMessage", listener: (message: unknown) => void): unknown
}

/** The `globalThis` slots, typed. */
export interface CliRuntimeGlobals {
	[CLI_RUNTIME_GLOBAL_SLOTS.vscode]?: unknown
	[CLI_RUNTIME_GLOBAL_SLOTS.extensionHost]?: CliExtensionHostSlot
}

/** Publishes the shim API and the host on `target` (default `globalThis`). */
export function setCliRuntimeGlobals(
	slots: { vscode: unknown; extensionHost: CliExtensionHostSlot },
	target: CliRuntimeGlobals = globalThis as CliRuntimeGlobals,
): void {
	target[CLI_RUNTIME_GLOBAL_SLOTS.vscode] = slots.vscode
	target[CLI_RUNTIME_GLOBAL_SLOTS.extensionHost] = slots.extensionHost
}

/** Removes both slots from `target` (default `globalThis`). */
export function clearCliRuntimeGlobals(target: CliRuntimeGlobals = globalThis as CliRuntimeGlobals): void {
	delete target[CLI_RUNTIME_GLOBAL_SLOTS.vscode]
	delete target[CLI_RUNTIME_GLOBAL_SLOTS.extensionHost]
}

/** What `CliCloudAuthApi.getStatus` reports. */
export interface CliCloudAuthStatus {
	/** Credentials are stored (the session may still be starting or unreachable). */
	authenticated: boolean
	/** The auth service's state (`AuthState` in ./cloud.ts). */
	state: string
	/** The signed-in user's primary email, once the cloud has answered. */
	userEmail?: string
	/** The cloud API the extension talks to. */
	cloudApiUrl: string
}

/**
 * The object `activate()` returns under `ROO_CLI_CLOUD_AUTH_ONLY`: the cloud
 * sign-in of `tumble auth cloud`, on the same secrets as a normal run.
 */
export interface CliCloudAuthApi {
	/**
	 * Starts a sign-in whose browser lands on `<authRedirect>/auth/clerk/callback`
	 * (a loopback address). The sign-in URL goes to `vscode.env.openExternal`.
	 */
	login(authRedirect: string): Promise<void>
	/** Checks the state, exchanges the ticket and stores the credentials. */
	handleAuthCallback(code: string, state: string, organizationId?: string | null): Promise<void>
	logout(): Promise<void>
	getStatus(): CliCloudAuthStatus
	/**
	 * Resolves once the session is settled (signed out, active with the user
	 * known, or inactive) or after `timeoutMs`, with the status at that point.
	 */
	waitForSettledSession(timeoutMs: number): Promise<CliCloudAuthStatus>
	/** Lists or searches the signed-in user's cloud tasks via `/api/tasks`. */
	listCloudTasks?(params?: CloudTaskListParams): Promise<CloudTaskListResponse>
	/** Fetches a redacted handoff briefing for a cloud task via `/api/tasks/{taskId}/handoff`. */
	getCloudTaskHandoff?(taskId: string, params?: CloudTaskHandoffParams): Promise<CloudTaskHandoff>
	/** Stops the cloud service. */
	dispose(): void
}
