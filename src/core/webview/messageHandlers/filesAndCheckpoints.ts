// Files, images, mentions, external links and checkpoints.

import * as path from "path"
import * as os from "os"
import * as fs from "fs/promises"
import * as vscode from "vscode"
import { checkoutDiffPayloadSchema, checkoutRestorePayloadSchema } from "@tumble-code/types"
import { isOpenableExternalUrl } from "@tumble-code/core/browser"
import pWaitFor from "p-wait-for"
import { t } from "../../../i18n"
import { openImage, parseImageDataUri, saveImage } from "../../../integrations/misc/image-handler"
import { openFile } from "../../../integrations/misc/open-file"
import { selectImages } from "../../../integrations/misc/process-images"
import { expandHomePath, resolveLocalImageForWebview } from "../../../integrations/misc/resolve-local-image"
import { resolveDefaultSaveUri, saveLastExportPath } from "../../../utils/export"
import { isPathWithin, realPathOf } from "../../../utils/pathUtils"
import { openMention } from "../../mentions"
import { logger } from "../../../utils/logging"
import type { DomainHandlerMap } from "./types"

export const filesAndCheckpointsHandlers: DomainHandlerMap<"filesAndCheckpoints"> = {
	selectImages: async (ctx, message) => {
		const { provider } = ctx
		const images = await selectImages()
		await provider.postMessageToWebview({
			type: "selectedImages",
			images,
			context: message.context,
			messageTs: message.messageTs,
		})
	},

	openImage: (ctx, message) => {
		const raw = message.text ?? ""
		const isFilePath =
			!raw.startsWith("data:") &&
			!raw.startsWith("http:") &&
			!raw.startsWith("https:") &&
			!raw.startsWith("vscode-resource:") &&
			!raw.startsWith("file+.vscode-resource")
		if (isFilePath && raw) {
			let resolved = expandHomePath(raw)
			const cwd = ctx.getCurrentCwd()
			if (!path.isAbsolute(resolved) && cwd) {
				resolved = path.join(cwd, resolved)
			}
			openImage(resolved, { values: message.values })
			return
		}
		openImage(raw, { values: message.values })
	},

	resolveLocalImage: async (ctx, message) => {
		const { provider, getCurrentCwd } = ctx
		const webview = provider.getWebview?.()
		const localImage = await resolveLocalImageForWebview({
			rawSrc: message.text ?? "",
			cwd: getCurrentCwd(),
			webview,
		})
		await provider.postMessageToWebview({
			type: "localImage",
			requestId: message.requestId,
			localImage,
		})
	},

	saveImage: async (ctx, message) => {
		const { provider } = ctx
		if (message.dataUri) {
			const parsed = parseImageDataUri(message.dataUri)
			if (!parsed) {
				// Let saveImage show its invalid-URI error.
				await saveImage(message.dataUri, vscode.Uri.file(""))
				return
			}
			const defaultFileName = `img_${Date.now()}.${parsed.format}`

			const defaultUri = await resolveDefaultSaveUri(
				provider.contextProxy,
				"lastImageSavePath",
				defaultFileName,
				{
					useWorkspace: false,
					fallbackDir: path.join(os.homedir(), "Downloads"),
				},
			)

			const savedUri = await saveImage(message.dataUri, defaultUri)

			if (savedUri) {
				await saveLastExportPath(provider.contextProxy, "lastImageSavePath", savedUri)
			}
		}
	},

	openFile: (ctx, message) => {
		const { getCurrentCwd } = ctx
		let filePath: string = expandHomePath(message.text!)
		if (!path.isAbsolute(filePath)) {
			filePath = path.join(getCurrentCwd(), filePath)
		}
		openFile(filePath, message.values as { create?: boolean; content?: string; line?: number })
	},

	// §2.7 "Open diff": show a chat diff (a unified patch) in an editor tab, where
	// it gets the full width and VS Code's diff syntax colours. Untitled, so
	// nothing is written to disk.
	openDiff: async (_ctx, message) => {
		if (!message.text) return
		const doc = await vscode.workspace.openTextDocument({ content: message.text, language: "diff" })
		await vscode.window.showTextDocument(doc, { preview: true })
	},

	readFileContent: async (ctx, message) => {
		const { provider, getCurrentCwd } = ctx
		const relPath = message.text || ""
		if (!relPath) {
			provider.postMessageToWebview({
				type: "fileContent",
				fileContent: { path: relPath, content: null, error: "No path provided" },
			})
			return
		}
		try {
			const cwd = getCurrentCwd()
			if (!cwd) {
				provider.postMessageToWebview({
					type: "fileContent",
					fileContent: { path: relPath, content: null, error: "No workspace path available" },
				})
				return
			}
			const absPath = path.resolve(cwd, relPath)
			// The task's own cwd is the boundary: a worktree task lives outside
			// the workspace folders, so the workspace test would reject its files.
			// Both ends are resolved through symlinks: a link inside the cwd that
			// points elsewhere (`docs -> /etc` in a cloned repository) must not read
			// that target, and a cwd that is itself a link must not reject its own files.
			if (!isPathWithin(realPathOf(absPath), realPathOf(cwd))) {
				provider.postMessageToWebview({
					type: "fileContent",
					fileContent: { path: relPath, content: null, error: "Path is outside workspace" },
				})
				return
			}
			const content = await fs.readFile(absPath, "utf-8")
			provider.postMessageToWebview({ type: "fileContent", fileContent: { path: relPath, content } })
		} catch (err) {
			const errorMsg = err instanceof Error ? err.message : String(err)
			provider.postMessageToWebview({
				type: "fileContent",
				fileContent: { path: relPath, content: null, error: errorMsg },
			})
		}
	},

	openMention: (ctx, message) => {
		const { getCurrentCwd } = ctx
		openMention(getCurrentCwd(), message.text)
	},

	openExternal: (_ctx, message) => {
		// The URL can come from the model (a fetched page on a chat card): only
		// web and mail links open, never command:, file: or another handler.
		if (message.url && isOpenableExternalUrl(message.url)) {
			vscode.env.openExternal(vscode.Uri.parse(message.url))
		} else if (message.url) {
			logger.warn(`Refused to open a link that is not http, https or mailto: ${message.url.slice(0, 200)}`)
		}
	},

	checkpointDiff: async (ctx, message) => {
		const { provider } = ctx
		const result = checkoutDiffPayloadSchema.safeParse(message.payload)

		if (result.success) {
			await provider.getCurrentTask()?.checkpointDiff(result.data)
		}
	},

	checkpointRestore: async (ctx, message) => {
		const { provider } = ctx
		const result = checkoutRestorePayloadSchema.safeParse(message.payload)

		if (result.success) {
			await provider.cancelTask()

			try {
				await pWaitFor(() => provider.getCurrentTask()?.isInitialized === true, { timeout: 3_000 })
			} catch (error) {
				vscode.window.showErrorMessage(t("common:errors.checkpoint_timeout"))
			}

			try {
				await provider.getCurrentTask()?.checkpointRestore(result.data)
			} catch (error) {
				vscode.window.showErrorMessage(t("common:errors.checkpoint_failed"))
			}
		}
	},
}
