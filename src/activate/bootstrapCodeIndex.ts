import * as vscode from "vscode"

import type { ContextProxy } from "../core/config/ContextProxy"
import { CodeIndexManager } from "../services/code-index/manager"
import { logger } from "../utils/logging"

/**
 * Starts one CodeIndexManager per workspace folder in the background (never
 * blocking activation) and keeps them aligned as workspace folders change.
 * `initialize()` applies the enablement gates itself (feature enabled and
 * configured, folder enabled). Managers created lazily elsewhere are covered
 * by `disposeAll()` on deactivate; a removed folder's manager (watchers
 * included) is disposed immediately.
 */
export function bootstrapCodeIndex(context: vscode.ExtensionContext, contextProxy: ContextProxy): void {
	const startCodeIndexForFolder = (folder: vscode.WorkspaceFolder) => {
		const manager = CodeIndexManager.getInstance(context, folder.uri.fsPath)

		void manager?.initialize(contextProxy).catch((error) => {
			const message = error instanceof Error ? error.message : String(error)
			logger.error(
				`[CodeIndexManager] Error during background CodeIndexManager configuration/indexing for ${folder.uri.fsPath}: ${message}`,
			)
		})
	}

	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		startCodeIndexForFolder(folder)
	}

	context.subscriptions.push(
		{ dispose: () => CodeIndexManager.disposeAll() },
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			for (const folder of event.removed) {
				CodeIndexManager.disposeInstance(folder.uri.fsPath)
			}
			for (const folder of event.added) {
				startCodeIndexForFolder(folder)
			}
		}),
	)
}
