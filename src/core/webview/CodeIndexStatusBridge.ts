import type * as vscode from "vscode"

import type { ExtensionMessage } from "@tumble-code/types"

import { CodeIndexManager } from "../../services/code-index/manager"
import type { IndexProgressUpdate } from "../../services/code-index/interfaces/manager"

export interface CodeIndexStatusBridgeHost {
	readonly context: vscode.ExtensionContext
	readonly hasView: () => boolean
	readonly registerViewDisposable: (disposable: vscode.Disposable) => void
	readonly postMessage: (message: ExtensionMessage) => Promise<void>
}

/**
 * Tracks the active workspace's `CodeIndexManager` and forwards progress updates
 * to the webview panel.
 */
export class CodeIndexStatusBridge {
	private subscription?: vscode.Disposable
	private currentManager?: CodeIndexManager

	constructor(private readonly host: CodeIndexStatusBridgeHost) {}

	getManager(): CodeIndexManager | undefined {
		return CodeIndexManager.getInstance(this.host.context)
	}

	/** Subscribes to the current workspace manager if it changed and sends its initial status. */
	refresh(): void {
		const manager = this.getManager()
		if (manager === this.currentManager) {
			return
		}

		this.disposeSubscription()
		this.currentManager = manager

		if (!manager) {
			return
		}

		this.subscription = manager.onProgressUpdate((_update: IndexProgressUpdate) => {
			if (manager === this.getManager()) {
				void this.host.postMessage({
					type: "indexingStatusUpdate",
					values: manager.getCurrentStatus(),
				})
			}
		})

		if (this.host.hasView()) {
			this.host.registerViewDisposable(this.subscription)
		}

		void this.host.postMessage({
			type: "indexingStatusUpdate",
			values: manager.getCurrentStatus(),
		})
	}

	/** Clears the remembered manager reference (when the sidebar view is disposed). */
	reset(): void {
		this.currentManager = undefined
	}

	private disposeSubscription(): void {
		if (this.subscription) {
			this.subscription.dispose()
			this.subscription = undefined
		}
	}
}
