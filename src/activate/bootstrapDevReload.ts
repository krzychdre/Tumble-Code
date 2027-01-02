import * as path from "path"
import * as vscode from "vscode"

import { logger } from "../utils/logging"

const RELOAD_DEBOUNCE_DELAY_MS = 1_000

/**
 * In development mode, watches core source files and reloads the extension host
 * after a short debounce delay when changes are detected.
 */
export function bootstrapDevReload(context: vscode.ExtensionContext): void {
	if (process.env.NODE_ENV !== "development") {
		return
	}

	const watchPaths = [
		{ path: context.extensionPath, pattern: "**/*.ts" },
		{ path: path.join(context.extensionPath, "../packages/types"), pattern: "**/*.ts" },
		{ path: path.join(context.extensionPath, "../packages/telemetry"), pattern: "**/*.ts" },
		{ path: path.join(context.extensionPath, "node_modules/@tumble-code/cloud"), pattern: "**/*" },
	]

	logger.info(`♻️♻️♻️ Core auto-reloading: Watching for changes in ${watchPaths.map(({ path }) => path).join(", ")}`)

	let reloadTimeout: NodeJS.Timeout | undefined

	const debouncedReload = (uri: vscode.Uri) => {
		if (reloadTimeout) {
			clearTimeout(reloadTimeout)
		}

		logger.info(`♻️ ${uri.fsPath} changed; scheduling reload...`)

		reloadTimeout = setTimeout(() => {
			logger.info(`♻️ Reloading host after debounce delay...`)
			void vscode.commands.executeCommand("workbench.action.reloadWindow")
		}, RELOAD_DEBOUNCE_DELAY_MS)
	}

	for (const { path: watchPath, pattern } of watchPaths) {
		const relPattern = new vscode.RelativePattern(vscode.Uri.file(watchPath), pattern)
		const watcher = vscode.workspace.createFileSystemWatcher(relPattern, false, false, false)

		// Listen to all change types to ensure symlinked file updates trigger reloads.
		watcher.onDidChange(debouncedReload)
		watcher.onDidCreate(debouncedReload)
		watcher.onDidDelete(debouncedReload)

		context.subscriptions.push(watcher)
	}

	// Clean up the timeout on deactivation
	context.subscriptions.push({
		dispose: () => {
			if (reloadTimeout) {
				clearTimeout(reloadTimeout)
			}
		},
	})
}
