import * as vscode from "vscode"

import type { ExtensionMessage, MarketplaceInstalledMetadata } from "@tumble-code/types"

import type { MarketplaceManager } from "../../services/marketplace"
import { logger } from "../../utils/logging"

/**
 * Fetches marketplace items and installed metadata in parallel with safe fallbacks,
 * then posts a single `marketplaceData` message to the webview.
 */
export async function fetchAndPostMarketplaceData(
	marketplaceManager: MarketplaceManager,
	postMessage: (message: ExtensionMessage) => Promise<void>,
): Promise<void> {
	const [marketplaceResult, marketplaceInstalledMetadata] = await Promise.all([
		marketplaceManager.getMarketplaceItems().catch((error) => {
			logger.error("Failed to fetch marketplace items:", error)

			if (error instanceof Error && error.message.includes("timeout")) {
				vscode.window.showWarningMessage(
					"Marketplace data could not be loaded due to network restrictions. Core functionality remains available.",
				)
			}

			return { organizationMcps: [], marketplaceItems: [], errors: [error.message] }
		}),
		marketplaceManager.getInstallationMetadata().catch((error) => {
			logger.error("Failed to fetch installation metadata:", error)
			return { project: {}, global: {} } as MarketplaceInstalledMetadata
		}),
	])

	await postMessage({
		type: "marketplaceData",
		organizationMcps: marketplaceResult.organizationMcps || [],
		marketplaceItems: marketplaceResult.marketplaceItems || [],
		marketplaceInstalledMetadata: marketplaceInstalledMetadata || { project: {}, global: {} },
		errors: marketplaceResult.errors,
	})
}
