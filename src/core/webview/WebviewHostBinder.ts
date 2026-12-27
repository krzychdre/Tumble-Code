import * as vscode from "vscode"

import { getCustomSoundsDir } from "../../integrations/misc/custom-sounds"
import { logger } from "../../utils/logging"
import { getHmrHtml, getProductionHtml, openRouterOrigin, type WebviewHtmlOptions } from "./WebviewHtml"

export interface ActiveTaskDiagnosticsSnapshot {
	readonly taskId: string
	readonly abort: boolean
	readonly abandoned: boolean
	readonly clineMessages: readonly unknown[]
}

export interface WebviewHostBinderDeps {
	readonly extensionUri: vscode.Uri
	readonly globalStorageFsPath: string
	readonly extensionMode: vscode.ExtensionMode
	readonly title: string
	readonly hmrLogTag: string
	readonly getOpenRouterBaseUrl: () => Promise<string | undefined>
	readonly getCurrentTask: () => ActiveTaskDiagnosticsSnapshot | undefined
	readonly onActivated: () => void
	readonly onDidBecomeVisible: () => void
	readonly onHmrDevServerMissing: () => void
	readonly onDisposeTab: () => Promise<void>
	readonly onDisposeSidebar: () => void
	readonly registerGlobalDisposable: (disposable: vscode.Disposable) => void
}

/**
 * Owns VS Code webview host binding for ClineProvider: resource root assembly,
 * HMR/production HTML selection, panel-vs-sidebar visibility tracking, and
 * webview disposable/dispose wiring.
 */
export class WebviewHostBinder {
	private webviewDisposables: vscode.Disposable[] = []

	constructor(private readonly deps: WebviewHostBinderDeps) {}

	public registerDisposable(disposable: vscode.Disposable): void {
		this.webviewDisposables.push(disposable)
	}

	public clearResources(): void {
		for (const disposable of this.webviewDisposables.splice(0).reverse()) {
			disposable.dispose()
		}
	}

	public async bind(
		webviewView: vscode.WebviewView | vscode.WebviewPanel,
		options?: { onWebviewReady?: () => void },
	): Promise<void> {
		const inTabMode = "onDidChangeViewState" in webviewView

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: this.buildResourceRoots(),
		}

		webviewView.webview.html = await this.getHtml(webviewView.webview)
		options?.onWebviewReady?.()

		this.attachVisibilityTracking(webviewView)
		this.attachDisposeHandler(webviewView, inTabMode)
	}

	public logHiddenDiagnostics(): void {
		const task = this.deps.getCurrentTask()
		if (!task || task.abort || task.abandoned) {
			return
		}
		logger.info(
			`[Tumble Code] Webview hidden during active task.\n` +
				`  taskId:       ${task.taskId}\n` +
				`  messageCount: ${task.clineMessages.length}\n` +
				`  stackDepth:   1\n` +
				`  timestamp:    ${new Date().toISOString()}\n` +
				`If the panel appears gray after this, include this log when reporting the issue.`,
		)
	}

	private buildResourceRoots(): vscode.Uri[] {
		const resourceRoots = [this.deps.extensionUri]

		if (vscode.workspace.workspaceFolders) {
			resourceRoots.push(...vscode.workspace.workspaceFolders.map((folder) => folder.uri))
		}

		// Allow webview to load user-uploaded custom sound files (notification settings).
		resourceRoots.push(vscode.Uri.file(getCustomSoundsDir(this.deps.globalStorageFsPath)))

		return resourceRoots
	}

	private async htmlOptions(webview: vscode.Webview): Promise<WebviewHtmlOptions> {
		const openRouterBaseUrl = await this.deps.getOpenRouterBaseUrl()
		return {
			webview,
			extensionUri: this.deps.extensionUri,
			title: this.deps.title,
			connectOrigins: [openRouterOrigin(openRouterBaseUrl)],
		}
	}

	private async getHtml(webview: vscode.Webview): Promise<string> {
		const baseOptions = await this.htmlOptions(webview)
		if (this.deps.extensionMode === vscode.ExtensionMode.Development) {
			return getHmrHtml({
				...baseOptions,
				logTag: this.deps.hmrLogTag,
				onDevServerMissing: this.deps.onHmrDevServerMissing,
			})
		}
		return getProductionHtml(baseOptions)
	}

	private attachVisibilityTracking(webviewView: vscode.WebviewView | vscode.WebviewPanel): void {
		// https://github.com/microsoft/vscode-discussions/discussions/840
		if ("onDidChangeViewState" in webviewView) {
			// A panel's view state also changes when it merely loses or gains focus
			// while staying on screen. Only a hidden -> visible transition counts.
			let wasVisible = webviewView.visible
			const viewStateDisposable = webviewView.onDidChangeViewState(() => {
				if (webviewView.active) {
					this.deps.onActivated()
				}
				const isVisible = webviewView.visible
				if (isVisible === wasVisible) {
					return
				}
				wasVisible = isVisible
				if (isVisible) {
					this.deps.onDidBecomeVisible()
				} else {
					this.logHiddenDiagnostics()
				}
			})

			this.registerDisposable(viewStateDisposable)
		} else if ("onDidChangeVisibility" in webviewView) {
			const visibilityDisposable = webviewView.onDidChangeVisibility(() => {
				if (webviewView.visible) {
					this.deps.onActivated()
					this.deps.onDidBecomeVisible()
				} else {
					this.logHiddenDiagnostics()
				}
			})

			this.registerDisposable(visibilityDisposable)
		}
	}

	private attachDisposeHandler(webviewView: vscode.WebviewView | vscode.WebviewPanel, inTabMode: boolean): void {
		const disposable = webviewView.onDidDispose(async () => {
			if (inTabMode) {
				logger.info("Disposing ClineProvider instance for tab view")
				await this.deps.onDisposeTab()
			} else {
				logger.info("Clearing webview resources for sidebar view")
				this.clearResources()
				this.deps.onDisposeSidebar()
			}
		})
		this.deps.registerGlobalDisposable(disposable)
	}
}
