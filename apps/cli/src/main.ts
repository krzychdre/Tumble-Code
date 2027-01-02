import { Command, InvalidArgumentError } from "commander"

import { DEFAULT_FLAGS, REASONING_EFFORTS, type FlagOptions } from "@/types/index.js"
import { VERSION } from "@/lib/utils/version.js"
import { loadReactProductionBuilds } from "@/lib/utils/react-production.js"
import type { run } from "@/commands/cli/run.js"
import type { listCommands, listModes, listProfiles, listSessions } from "@/commands/cli/list.js"
import type { searchCloudSessions } from "@/commands/cli/cloud-sessions.js"

// Each command module is imported when its command runs: `--help`,
// `--version`, `doctor` and the others then skip the session's module graph
// (React, ink, the agent), which took about 250 ms.

const program = new Command()

program
	.name("tumble")
	.description(
		"Tumble Code CLI - starts an interactive session by default, use -p/--print for non-interactive output",
	)
	.version(VERSION)
	.enablePositionalOptions()
	.passThroughOptions()

program
	.argument("[prompt]", "Your prompt")
	.option("--prompt-file <path>", "Read prompt from a file instead of command line argument")
	.option("--create-with-session-id <session-id>", "Create a new task with a specific session ID (must be a UUID)")
	.option("--session-id <session-id>", "Resume a specific task by session ID")
	.option("-c, --continue", "Resume the most recent task in the current workspace", false)
	.option("-w, --workspace <path>", "Workspace directory path (defaults to current working directory)")
	.option("--resume", "Start with a picker of this workspace's earlier tasks to resume", false)
	.option("-p, --print", "Print response and exit (non-interactive mode)", false)
	.option("-e, --extension <path>", "Path to the extension bundle directory")
	.option("-d, --debug", "Enable debug output (includes detailed debug information)", false)
	.option("-a, --require-approval", "Require manual approval for actions", false)
	.option(
		"--provider <provider>",
		"API provider for every mode of this session (anthropic, openrouter, ollama, etc.; defaults to the provider profile of the mode)",
	)
	.option("-m, --model <model>", "Model for every mode of this session (defaults to the provider profile's model)")
	.option("--base-url <url>", "Base URL of the provider for every mode of this session")
	.option(
		"--mode <mode>",
		`Mode to start in (code, architect, ask, debug, etc.; defaults to the settings mode, then ${DEFAULT_FLAGS.mode})`,
	)
	.option("--terminal-shell <path>", "Absolute path to shell executable for inline terminal commands")
	.option(
		"-r, --reasoning-effort <effort>",
		`Reasoning effort for every mode of this session (${REASONING_EFFORTS.join(", ")}; defaults to the provider profile's)`,
	)
	.option(
		"--consecutive-mistake-limit <limit>",
		"Consecutive error/repetition limit before guidance prompt (0 disables the limit)",
		(value) => Number.parseInt(value, 10),
	)
	.option(
		"--command-execution-timeout <seconds>",
		`Seconds a shell command may run before it is stopped (0 means no limit; defaults to the settings value, then ${DEFAULT_FLAGS.commandExecutionTimeout})`,
	)
	.option("--exit-on-error", "Exit on API request errors instead of retrying", false)
	.option("--ephemeral", "Run without persisting state (uses temporary storage)", false)
	.option("--oneshot", "Exit upon task completion", false)
	.option(
		"--output-format <format>",
		'Output format (only works with --print): "text" (default), "json" (single result), or "stream-json" (realtime streaming)',
		"text",
	)
	.action(async (...args: Parameters<typeof run>) => {
		// Before anything imports React (react-production.ts).
		await loadReactProductionBuilds()
		const command = await import("@/commands/cli/run.js")
		await command.run(...args)
	})

const parseIntegerOption = (value: string): number => {
	if (!/^-?\d+$/.test(value.trim())) {
		throw new InvalidArgumentError(`Expected an integer, received "${value}".`)
	}
	return Number.parseInt(value.trim(), 10)
}

const listCommand = program
	.command("list")
	.description("List commands, modes, sessions, or profiles")
	.option("--cloud", "List cloud sessions from Tumble Code Cloud", false)
	.option("--format <format>", 'Output format: "json" (default) or "text"', "json")
	.option("--limit <n>", "Maximum number of cloud sessions to return (1-100)", parseIntegerOption)
	.option("--offset <n>", "Offset for cloud session pagination", parseIntegerOption)
	.enablePositionalOptions()
	.passThroughOptions()
	.action(async (options: { cloud?: boolean; format?: string; limit?: number; offset?: number }) => {
		if (!options.cloud) {
			listCommand.help()
			return
		}
		const { listCloudSessions } = await import("@/commands/cli/cloud-sessions.js")
		await runAndExit(() => listCloudSessions(options))
	})

const applyListOptions = (command: Command) =>
	command
		.option("-w, --workspace <path>", "Workspace directory path (defaults to current working directory)")
		.option("-e, --extension <path>", "Path to the extension bundle directory")
		.option("--format <format>", 'Output format: "json" (default) or "text"', "json")
		.option("-d, --debug", "Enable debug output", false)

// Runs a one-shot subcommand: exit 0 when it finishes, else print the error and exit 1.
const runAndExit = async (action: () => Promise<void>) => {
	try {
		await action()
		process.exit(0)
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		console.error(`[CLI] Error: ${message}`)
		process.exit(1)
	}
}

applyListOptions(listCommand.command("commands").description("List available slash commands")).action(
	async (options: Parameters<typeof listCommands>[0]) => {
		const { listCommands } = await import("@/commands/cli/list.js")
		await runAndExit(() => listCommands(options))
	},
)

applyListOptions(listCommand.command("modes").description("List available modes")).action(
	async (options: Parameters<typeof listModes>[0]) => {
		const { listModes } = await import("@/commands/cli/list.js")
		await runAndExit(() => listModes(options))
	},
)

applyListOptions(
	listCommand
		.command("sessions")
		.description("List task sessions")
		.option("--cloud", "List cloud sessions from Tumble Code Cloud", false)
		.option("--limit <n>", "Maximum number of cloud sessions to return (1-100)", parseIntegerOption)
		.option("--offset <n>", "Offset for cloud session pagination", parseIntegerOption),
).action(async (options: Parameters<typeof listSessions>[0]) => {
	const { listSessions } = await import("@/commands/cli/list.js")
	await runAndExit(() => listSessions(options))
})

program
	.command("search <query>")
	.description("Search your cloud sessions in Tumble Code Cloud")
	.option("--format <format>", 'Output format: "json" (default) or "text"', "json")
	.option("--project <id>", "Filter by cloud project ID")
	.option("--model <model>", "Filter by model name")
	.option("--client <kind>", "Filter by client kind: vscode or cli")
	.option("--limit <n>", "Maximum number of results to return (1-100)", parseIntegerOption)
	.option("--offset <n>", "Offset for pagination", parseIntegerOption)
	.action(async (query: string, options: Parameters<typeof searchCloudSessions>[1]) => {
		const { searchCloudSessions } = await import("@/commands/cli/cloud-sessions.js")
		await runAndExit(() => searchCloudSessions(query, options))
	})

program
	.command("resume")
	.description("Continue a cloud session locally using a redacted handoff briefing")
	.requiredOption("--cloud <task-id>", "Cloud task ID to hand off into a new local session")
	.option("-w, --workspace <path>", "Workspace directory path (defaults to current working directory)")
	.option("-e, --extension <path>", "Path to the extension bundle directory")
	.option("--provider <provider>", "API provider for every mode of this session")
	.option("-m, --model <model>", "Model for every mode of this session")
	.option("--base-url <url>", "Base URL of the provider for every mode of this session")
	.option("--mode <mode>", `Mode to start in (defaults to the settings mode, then ${DEFAULT_FLAGS.mode})`)
	.option("-p, --print", "Print response and exit (non-interactive mode)", false)
	.option("-a, --require-approval", "Require manual approval for actions", false)
	.option("-d, --debug", "Enable debug output", false)
	.option("--exit-on-error", "Exit on API request errors instead of retrying", false)
	.option("--ephemeral", "Run without persisting state (uses temporary storage)", false)
	.option("--oneshot", "Exit upon task completion", false)
	.option(
		"--output-format <format>",
		'Output format (only works with --print): "text" (default), "json", or "stream-json"',
		"text",
	)
	.action(
		async (
			options: { cloud: string } & Partial<
				Pick<
					FlagOptions,
					| "workspace"
					| "extension"
					| "provider"
					| "model"
					| "baseUrl"
					| "mode"
					| "print"
					| "requireApproval"
					| "debug"
					| "exitOnError"
					| "ephemeral"
					| "oneshot"
					| "outputFormat"
				>
			>,
		) => {
			try {
				const { buildCloudHandoffPrompt, fetchCloudTaskHandoff } =
					await import("@/commands/cli/cloud-sessions.js")
				const handoff = await fetchCloudTaskHandoff(options.cloud)
				const prompt = buildCloudHandoffPrompt(handoff)
				await loadReactProductionBuilds()
				const { run: runCli } = await import("@/commands/cli/run.js")
				await runCli(prompt, {
					workspace: options.workspace,
					extension: options.extension,
					provider: options.provider,
					model: options.model,
					baseUrl: options.baseUrl,
					mode: options.mode,
					print: Boolean(options.print),
					requireApproval: Boolean(options.requireApproval),
					debug: Boolean(options.debug),
					exitOnError: Boolean(options.exitOnError),
					ephemeral: Boolean(options.ephemeral),
					oneshot: Boolean(options.oneshot),
					continue: false,
					resume: false,
					outputFormat: options.outputFormat,
				})
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				console.error(`[CLI] Error: ${message}`)
				process.exit(1)
			}
		},
	)

applyListOptions(listCommand.command("profiles").description("List provider profiles and mode bindings")).action(
	async (options: Parameters<typeof listProfiles>[0]) => {
		const { listProfiles } = await import("@/commands/cli/list.js")
		await runAndExit(() => listProfiles(options))
	},
)

program
	.command("upgrade")
	.description("Upgrade Tumble Code CLI to the latest version")
	.action(async () => {
		const { upgrade } = await import("@/commands/cli/upgrade.js")
		await runAndExit(() => upgrade())
	})

program
	.command("doctor")
	.description("Check the extension bundle, ripgrep, Node.js, the MCP config and the cloud connection")
	.option("-e, --extension <path>", "Path to the extension bundle directory")
	.action(async (options: { extension?: string }) => {
		const { doctor } = await import("@/commands/cli/doctor.js")
		process.exit(await doctor(options))
	})

const authCommand = program.command("auth").description("Manage provider and cloud authentication")

const codexAuthCommand = authCommand
	.command("codex")
	.description("Manage Sign in with ChatGPT for the ChatGPT Plus/Pro provider")

codexAuthCommand
	.command("login")
	.description("Sign in with ChatGPT and allow Tumble Code to use your ChatGPT plan")
	.action(async () => {
		const { loginToOpenAiCodex } = await import("@/commands/auth/openai-codex.js")
		const result = await loginToOpenAiCodex()
		process.exit(result.success ? 0 : 1)
	})

codexAuthCommand
	.command("logout")
	.description("Revoke the ChatGPT session and remove the stored tokens")
	.action(async () => {
		const { logoutFromOpenAiCodex } = await import("@/commands/auth/openai-codex.js")
		const result = await logoutFromOpenAiCodex()
		process.exit(result.success ? 0 : 1)
	})

codexAuthCommand
	.command("status")
	.description("Show whether Tumble Code is signed in with ChatGPT")
	.action(async () => {
		const { getOpenAiCodexAuthStatus } = await import("@/commands/auth/openai-codex.js")
		const result = await getOpenAiCodexAuthStatus()
		process.exit(result.authenticated ? 0 : 1)
	})

const cloudAuthCommand = authCommand
	.command("cloud")
	.description("Manage the Tumble Code Cloud sign-in (set cloudApiUrl in ~/.roo/settings.json first)")

cloudAuthCommand
	.command("login")
	.description("Sign in to Tumble Code Cloud in the browser; signed-in runs send usage telemetry to it")
	.action(async () => {
		const { loginToCloud } = await import("@/commands/auth/cloud.js")
		const result = await loginToCloud()
		process.exit(result.success ? 0 : 1)
	})

cloudAuthCommand
	.command("logout")
	.description("Sign out from Tumble Code Cloud and remove the stored credentials")
	.action(async () => {
		const { logoutFromCloud } = await import("@/commands/auth/cloud.js")
		const result = await logoutFromCloud()
		process.exit(result.success ? 0 : 1)
	})

cloudAuthCommand
	.command("status")
	.description("Show whether the CLI is signed in to Tumble Code Cloud, as whom, and which cloud")
	.action(async () => {
		const { getCloudAuthStatus } = await import("@/commands/auth/cloud.js")
		const result = await getCloudAuthStatus()
		process.exit(result.authenticated ? 0 : 1)
	})

program.parse()
