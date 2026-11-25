import type {
	CodebaseIndexEmbedderProvider,
	GlobalSettings,
	ReasoningEffortExtended,
	SecretState,
} from "@tumble-code/types"
import type { ProfilesSection } from "@tumble-code/core"
import type { OutputFormat } from "./json-events.js"

export { supportedProviders } from "@/lib/utils/provider-types.js"

export type ReasoningEffortFlagOptions = ReasoningEffortExtended | "unspecified" | "disabled"

export type FlagOptions = {
	promptFile?: string
	createWithSessionId?: string
	sessionId?: string
	continue: boolean
	workspace?: string
	print: boolean
	extension?: string
	debug: boolean
	requireApproval: boolean
	exitOnError: boolean
	/** Raw --provider value (an alias such as "tumble" too); run() checks it. */
	provider?: string
	model?: string
	baseUrl?: string
	mode?: string
	terminalShell?: string
	reasoningEffort?: ReasoningEffortFlagOptions
	consecutiveMistakeLimit?: number
	/** Raw --command-execution-timeout value; run() validates it together with the settings value. */
	commandExecutionTimeout?: string
	ephemeral: boolean
	oneshot: boolean
	/** Start the TUI with the task history picker open. */
	resume: boolean
	outputFormat?: OutputFormat
}

export interface CliSettings {
	/** Default mode to use (e.g., "code", "architect", "ask", "debug") */
	mode?: string
	/** Default consecutive error/repetition limit before guidance prompts */
	consecutiveMistakeLimit?: number
	/** Seconds a shell command may run before it is stopped; 0 means no limit (default 300) */
	commandExecutionTimeout?: number
	/**
	 * How many parallel subagents may run at once in the whole run (default 3,
	 * at most 20, -1 for no limit; 0 or 1 turns subagents off), the extension's "Max parallel
	 * subagents". A profile's maxConcurrentRequests caps them further per model.
	 */
	maxParallelSubagents?: number
	/** Require manual approval for tools/commands/browser/MCP actions */
	requireApproval?: boolean
	/** @deprecated Legacy inverse setting kept for backward compatibility */
	dangerouslySkipPermissions?: boolean
	/** Exit upon task completion */
	oneshot?: boolean
	/**
	 * File with the global MCP servers (same format as a project's
	 * .roo/mcp.json). Defaults to ~/.roo/mcp.json; point it at the VS Code
	 * extension's mcp_settings.json to share one list with the editor.
	 */
	mcpSettingsPath?: string
	/**
	 * The Tumble Code Cloud API (for example https://cloud.example.com) that
	 * `tumble auth cloud login` signs in to and a signed-in run sends its
	 * telemetry to. Without it the TUMBLE_CODE_API_URL environment variable
	 * applies.
	 */
	cloudApiUrl?: string
	/**
	 * IANA time zone (for example "Europe/Warsaw") for the times the CLI shows
	 * and tells the model. Only needed where the system zone is missing or
	 * wrong, such as a container without /etc/localtime; overrides TZ.
	 */
	timeZone?: string
	/** The code index (semantic code search), see lib/utils/code-index-settings.ts. */
	codeIndex?: CliCodeIndexSettings
	/**
	 * The provider profiles, shared with the VS Code extension, which reads and
	 * writes them (ProviderSettingsManager): each mode runs its bound profile,
	 * else the current one.
	 */
	profiles?: ProfilesSection
	/**
	 * Written by the VS Code extension on every settings change; do not edit
	 * it, the next change replaces it. The run applies it under everything
	 * else in this file and the flags.
	 */
	vscode?: CliVscodeSection
}

/** The `vscode` section of the settings file (src/core/config/cliSettingsMirror.ts in the extension). */
export interface CliVscodeSection {
	/** The editor's global settings, without its approvals, profiles, terminal and view state. */
	settings?: Partial<GlobalSettings>
	/** The keys of the editor's code index: the active embedder's and Qdrant's. */
	codeIndexSecrets?: Partial<SecretState>
}

/**
 * The `codeIndex` entry of the settings file, the same settings as the code
 * index settings of VS Code. Each key set here wins over the `vscode` section.
 */
export interface CliCodeIndexSettings {
	/** Index the workspace and offer codebase_search; defaults to true once this entry exists. */
	enabled?: boolean
	/** Qdrant server, e.g. "http://localhost:6333". */
	qdrantUrl?: string
	qdrantApiKey?: string
	/** Name of the environment variable holding the Qdrant key, instead of qdrantApiKey. */
	qdrantApiKeyEnv?: string
	/** The embedding provider, as in VS Code. */
	embedder?: CodebaseIndexEmbedderProvider
	/** The embedder's server (openai-compatible and ollama). */
	baseUrl?: string
	/** The embedding model id. */
	model?: string
	/** The model's vector size, for a model the extension does not know. */
	dimension?: number
	/** The embedder's API key. */
	apiKey?: string
	/** Name of the environment variable holding the embedder's key, instead of apiKey. */
	apiKeyEnv?: string
	/** Lowest similarity a search result needs, 0 to 1. */
	searchMinScore?: number
	/** Most results a search returns, 10 to 200. */
	searchMaxResults?: number
}
