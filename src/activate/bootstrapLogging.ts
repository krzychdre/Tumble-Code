import * as vscode from "vscode"

import type { CliRuntimeEnv } from "@tumble-code/types"

import { Package } from "../shared/package"
import { configureLogger, logger, setDebugLogging } from "../utils/logging"
import { perfCounters } from "../utils/perfCounters"

/**
 * Creates the extension output channel, configures the shared logger, and keeps
 * debug logging and `[perf]` counters synced with `roo-cline.debug`.
 */
export function bootstrapLogging(context: vscode.ExtensionContext, cliRuntime: CliRuntimeEnv): vscode.OutputChannel {
	const outputChannel = vscode.window.createOutputChannel(Package.outputChannel)
	context.subscriptions.push(outputChannel)

	const isDebugSettingOn = () => vscode.workspace.getConfiguration(Package.name).get<boolean>("debug", false) === true

	// Before anything below can log (settings migrations run during activation).
	configureLogger({
		appendLine: (line) => outputChannel.appendLine(line),
		// A development host keeps a console copy for the debugger. The CLI mutes the
		// console except console.error, which it writes to its debug log file, so it
		// gets errors only and its terminal UI stays clean.
		consoleLevel:
			context.extensionMode === vscode.ExtensionMode.Development
				? "debug"
				: cliRuntime.isCliRuntime || cliRuntime.codexAuthOnly || cliRuntime.cloudAuthOnly
					? "error"
					: undefined,
		debug: isDebugSettingOn(),
	})
	logger.info(`${Package.name} extension activated - ${JSON.stringify(Package)}`)

	// The debug setting turns on debug log lines and the [perf] counters.
	const syncDebugSetting = () => {
		const enabled = isDebugSettingOn()
		setDebugLogging(enabled)
		perfCounters.setEnabled(enabled)
	}
	syncDebugSetting()
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration(`${Package.name}.debug`)) {
				syncDebugSetting()
			}
		}),
	)

	return outputChannel
}
