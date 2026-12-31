// Debug views: raw task history files, error diagnostics, markdown preview, plan review
// and the window reload a stale webview asks for after the extension files were replaced.

import * as path from "path"
import * as fs from "fs/promises"
import * as vscode from "vscode"
import { openFile } from "../../../integrations/misc/open-file"
import { rewriteMarkdownLocalImagesForPreview } from "../../../integrations/misc/resolve-local-image"
import { fileExistsAtPath } from "../../../utils/fs"
import { writePrivateTempFile } from "../../../utils/privateTempFile"
import { generateErrorDiagnostics } from "../diagnosticsHandler"
import type { DomainHandlerMap, MessageHandler } from "./types"
import { logger } from "../../../utils/logging"

const openDebugHistory: MessageHandler = async (ctx, message) => {
	const { provider } = ctx
	const currentTask = provider.getCurrentTask()
	if (!currentTask) {
		vscode.window.showErrorMessage("No active task to view history for")
		return
	}

	try {
		const { getTaskDirectoryPath } = await import("../../../utils/storage")
		const globalStoragePath = provider.contextProxy.globalStorageUri.fsPath
		const taskDirPath = await getTaskDirectoryPath(globalStoragePath, currentTask.taskId)

		const fileName = message.type === "openDebugApiHistory" ? "api_conversation_history.json" : "ui_messages.json"
		const sourceFilePath = path.join(taskDirPath, fileName)

		// Check if file exists
		if (!(await fileExistsAtPath(sourceFilePath))) {
			vscode.window.showErrorMessage(`File not found: ${fileName}`)
			return
		}

		// Read the source file
		const content = await fs.readFile(sourceFilePath, "utf8")
		let jsonContent: unknown

		try {
			jsonContent = JSON.parse(content)
		} catch {
			vscode.window.showErrorMessage(`Failed to parse ${fileName}`)
			return
		}

		// Prettify the JSON
		const prettifiedContent = JSON.stringify(jsonContent, null, 2)

		// Create a temporary file only this user can read
		const tempFileName = `roo-debug-${message.type === "openDebugApiHistory" ? "api" : "ui"}-${currentTask.taskId.slice(0, 8)}-${Date.now()}.json`
		const tempFilePath = await writePrivateTempFile(tempFileName, prettifiedContent)

		// Open the temp file in VS Code
		const doc = await vscode.workspace.openTextDocument(tempFilePath)
		await vscode.window.showTextDocument(doc, { preview: true })
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error)
		logger.error(`Error opening debug history: ${errorMessage}`)
		vscode.window.showErrorMessage(`Failed to open debug history: ${errorMessage}`)
	}
}

export const debugHandlers: DomainHandlerMap<"debug"> = {
	openMarkdownPreview: async (ctx, message) => {
		const { provider } = ctx
		if (message.text) {
			try {
				const previewMarkdown = rewriteMarkdownLocalImagesForPreview(message.text, ctx.getCurrentCwd())
				const tempFilePath = await writePrivateTempFile(`roo-preview-${Date.now()}.md`, previewMarkdown)

				const doc = await vscode.workspace.openTextDocument(tempFilePath)
				await vscode.commands.executeCommand("markdown.showPreview", doc.uri)
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error)
				logger.error(`Error opening markdown preview: ${errorMessage}`)
				vscode.window.showErrorMessage(`Failed to open markdown preview: ${errorMessage}`)
			}
		}
	},

	openPlanReview: async (ctx, message) => {
		const { provider, getCurrentCwd } = ctx
		const { PlanReviewPanel } = await import("../PlanReviewPanel")
		if (message.text) {
			// File mode: resolve path like openFile does.
			let filePath: string = message.text
			if (!path.isAbsolute(filePath)) {
				filePath = path.join(getCurrentCwd(), filePath)
			}
			await PlanReviewPanel.open(provider.context, { filePath })
		} else if (message.values?.markdown) {
			// Content mode: raw markdown passed from the webview.
			await PlanReviewPanel.open(provider.context, {
				markdown: message.values.markdown as string,
			})
		}
	},

	openDebugApiHistory: openDebugHistory,

	openDebugUiHistory: openDebugHistory,

	downloadErrorDiagnostics: async (ctx, message) => {
		const { provider } = ctx
		const currentTask = provider.getCurrentTask()
		if (!currentTask) {
			vscode.window.showErrorMessage("No active task to generate diagnostics for")
			return
		}

		await generateErrorDiagnostics({
			taskId: currentTask.taskId,
			globalStoragePath: provider.contextProxy.globalStorageUri.fsPath,
			values: message.values,
		})
	},

	// The webview could not fetch a lazy chunk: the extension was reinstalled or
	// updated on disk while this window kept running the old build.
	reloadWindow: async () => {
		await vscode.commands.executeCommand("workbench.action.reloadWindow")
	},
}
