// Marketplace browsing, install and removal.

import * as vscode from "vscode"
import type { MarketplaceItemType } from "../../../services/marketplace"
import { installSkillsFromSource, previewSkillSource } from "../../../services/skills/SkillImporter"
import type { DomainHandlerMap } from "./types"
import { logger } from "../../../utils/logging"

export const marketplaceHandlers: DomainHandlerMap<"marketplace"> = {
	filterMarketplaceItems: async (ctx, message) => {
		const { provider, marketplaceManager } = ctx
		if (marketplaceManager && message.filters) {
			try {
				await marketplaceManager.updateWithFilteredItems({
					type: message.filters.type as MarketplaceItemType | undefined,
					search: message.filters.search,
					tags: message.filters.tags,
				})
				await provider.postStateToWebviewWithoutClineMessages()
			} catch (error) {
				logger.error("Marketplace: Error filtering items:", error)
				vscode.window.showErrorMessage("Failed to filter marketplace items")
			}
		}
	},

	fetchMarketplaceData: async (ctx) => {
		const { provider } = ctx
		// Fetch marketplace data on demand
		await provider.fetchMarketplaceData()
	},

	installMarketplaceItem: async (ctx, message) => {
		const { provider, marketplaceManager } = ctx
		if (marketplaceManager && message.mpItem && message.mpInstallOptions) {
			try {
				const configFilePath = await marketplaceManager.installMarketplaceItem(
					message.mpItem,
					message.mpInstallOptions,
				)
				await provider.postStateToWebviewWithoutClineMessages()
				logger.info(`Marketplace item installed and config file opened: ${configFilePath}`)

				// Send success message to webview
				provider.postMessageToWebview({
					type: "marketplaceInstallResult",
					success: true,
					slug: message.mpItem.id,
				})
			} catch (error) {
				logger.error(`Error installing marketplace item: ${error}`)
				// Send error message to webview
				provider.postMessageToWebview({
					type: "marketplaceInstallResult",
					success: false,
					error: error instanceof Error ? error.message : String(error),
					slug: message.mpItem.id,
				})
			}
		}
	},

	removeInstalledMarketplaceItem: async (ctx, message) => {
		const { provider, marketplaceManager } = ctx
		if (marketplaceManager && message.mpItem && message.mpInstallOptions) {
			try {
				await marketplaceManager.removeInstalledMarketplaceItem(message.mpItem, message.mpInstallOptions)
				await provider.postStateToWebviewWithoutClineMessages()

				// Send success message to webview
				provider.postMessageToWebview({
					type: "marketplaceRemoveResult",
					success: true,
					slug: message.mpItem.id,
				})
			} catch (error) {
				logger.error(`Error removing marketplace item: ${error}`)

				// Show error message to user
				vscode.window.showErrorMessage(
					`Failed to remove marketplace item: ${error instanceof Error ? error.message : String(error)}`,
				)

				// Send error message to webview
				provider.postMessageToWebview({
					type: "marketplaceRemoveResult",
					success: false,
					error: error instanceof Error ? error.message : String(error),
					slug: message.mpItem.id,
				})
			}
		} else {
			// MarketplaceManager not available or missing required parameters
			const errorMessage = !marketplaceManager
				? "Marketplace manager is not available"
				: "Missing required parameters for marketplace item removal"
			logger.error(errorMessage)

			vscode.window.showErrorMessage(errorMessage)

			if (message.mpItem?.id) {
				provider.postMessageToWebview({
					type: "marketplaceRemoveResult",
					success: false,
					error: errorMessage,
					slug: message.mpItem.id,
				})
			}
		}
	},

	previewSkillSource: async (ctx, message) => {
		const { provider } = ctx
		const url = message.skillSourceUrl?.trim() ?? ""
		if (!url) {
			provider.postMessageToWebview({
				type: "skillSourcePreview",
				skillSourcePreview: {
					url: "",
					repoUrl: "",
					ref: "main",
					skills: [],
					error: "Please enter a GitHub repository URL or owner/repo shorthand.",
				},
			})
			return
		}

		try {
			const preview = await previewSkillSource(url)
			provider.postMessageToWebview({
				type: "skillSourcePreview",
				skillSourcePreview: preview,
			})
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`Error previewing skill source ${url}: ${errorMessage}`)
			provider.postMessageToWebview({
				type: "skillSourcePreview",
				skillSourcePreview: {
					url,
					repoUrl: url,
					ref: "main",
					skills: [],
					error: errorMessage,
				},
			})
		}
	},

	importSkillsFromUrl: async (ctx, message) => {
		const { provider } = ctx
		const url = message.skillSourceUrl?.trim() ?? ""
		const skillPaths = message.skillPaths ?? []
		const target = message.skillImportTarget ?? "project"

		if (!url || skillPaths.length === 0) {
			provider.postMessageToWebview({
				type: "skillImportResult",
				skillImportResult: {
					success: false,
					error: "Missing repository URL or skill selection.",
				},
			})
			return
		}

		try {
			const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
			const result = await installSkillsFromSource({
				repoUrl: url,
				skillPaths,
				target,
				workspacePath,
			})

			const skillsManager = provider.getSkillsManager()
			if (skillsManager) {
				await skillsManager.discoverSkills()
				await provider.postMessageToWebview({
					type: "skills",
					skills: skillsManager.getSkillsMetadata(),
				})
			}

			await provider.fetchMarketplaceData()
			await provider.postStateToWebviewWithoutClineMessages()

			provider.postMessageToWebview({
				type: "skillImportResult",
				skillImportResult: {
					success: result.installed.length > 0 && result.failed.length === 0,
					installed: result.installed.map((i) => i.name),
					failed: result.failed,
					...(result.installed.length === 0 && result.failed.length > 0
						? { error: result.failed.map((f) => `${f.name}: ${f.error}`).join("; ") }
						: {}),
				},
			})
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`Error importing skills from ${url}: ${errorMessage}`)
			provider.postMessageToWebview({
				type: "skillImportResult",
				skillImportResult: {
					success: false,
					error: errorMessage,
				},
			})
		}
	},
}
