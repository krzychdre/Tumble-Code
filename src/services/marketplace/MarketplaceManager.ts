import * as fs from "fs/promises"
import * as path from "path"

import * as vscode from "vscode"
import * as yaml from "yaml"

import type { OrganizationSettings, MarketplaceItem, MarketplaceItemType, McpMarketplaceItem } from "@tumble-code/types"
import { TelemetryEventName } from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"
import { CloudService } from "@tumble-code/cloud"

import { GlobalFileNames } from "../../shared/globalFileNames"
import { ensureSettingsDirectoryExists } from "../../utils/globalContext"
import { getGlobalMcpSettingsPath } from "../mcp/mcpSettingsPath"
import { t } from "../../i18n"
import type { CustomModesManager } from "../../core/config/CustomModesManager"
import type { SkillsManager } from "../skills/SkillsManager"

import { RemoteConfigLoader } from "./RemoteConfigLoader"
import { SimpleInstaller } from "./SimpleInstaller"
import { logger } from "../../utils/logging"

export interface MarketplaceItemsResponse {
	organizationMcps: MarketplaceItem[]
	marketplaceItems: MarketplaceItem[]
	errors?: string[]
}

export class MarketplaceManager {
	private configLoader: RemoteConfigLoader
	private installer: SimpleInstaller

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly customModesManager?: CustomModesManager,
		private readonly skillsManager?: SkillsManager,
	) {
		this.configLoader = new RemoteConfigLoader()
		this.installer = new SimpleInstaller(context, customModesManager, skillsManager)
	}

	async getMarketplaceItems(): Promise<MarketplaceItemsResponse> {
		try {
			const errors: string[] = []

			let orgSettings: OrganizationSettings | undefined

			try {
				if (CloudService.hasInstance() && CloudService.instance.isAuthenticated()) {
					orgSettings = CloudService.instance.getOrganizationSettings()
				}
			} catch (orgError) {
				logger.warn("Failed to load organization settings:", orgError)
				const orgErrorMessage = orgError instanceof Error ? orgError.message : String(orgError)
				errors.push(`Organization settings: ${orgErrorMessage}`)
			}

			const allMarketplaceItems = await this.configLoader.loadAllItems(orgSettings?.hideMarketplaceMcps)
			let organizationMcps: MarketplaceItem[] = []
			let marketplaceItems = allMarketplaceItems

			if (orgSettings) {
				if (orgSettings.mcps && orgSettings.mcps.length > 0) {
					organizationMcps = orgSettings.mcps.map((mcp: McpMarketplaceItem): MarketplaceItem => ({
						...mcp,
						type: "mcp" as const,
					}))
				}

				if (orgSettings.hiddenMcps && orgSettings.hiddenMcps.length > 0) {
					const hiddenMcpIds = new Set(orgSettings.hiddenMcps)
					marketplaceItems = allMarketplaceItems.filter(
						(item) => item.type !== "mcp" || !hiddenMcpIds.has(item.id),
					)
				}
			}

			return {
				organizationMcps,
				marketplaceItems,
				errors: errors.length > 0 ? errors : undefined,
			}
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error("Failed to load marketplace items:", error)

			return {
				organizationMcps: [],
				marketplaceItems: [],
				errors: [errorMessage],
			}
		}
	}

	async getCurrentItems(): Promise<MarketplaceItem[]> {
		const result = await this.getMarketplaceItems()
		return [...result.organizationMcps, ...result.marketplaceItems]
	}

	filterItems(
		items: MarketplaceItem[],
		filters: { type?: MarketplaceItemType; search?: string; tags?: string[] },
	): MarketplaceItem[] {
		const tokens = (filters.search ?? "").toLowerCase().split(/\s+/).filter(Boolean)

		return items.filter((item) => {
			// Type filter
			if (filters.type && item.type !== filters.type) {
				return false
			}

			// Search filter (multi-token match across metadata)
			if (tokens.length > 0) {
				const parts = [item.id, item.name, item.description, item.author ?? "", ...(item.tags ?? [])]
				if (item.type === "skill") {
					parts.push(item.sourceRepo ?? "", item.packName ?? "", ...(item.triggers ?? []))
				}
				const searchableText = parts.join(" ").toLowerCase()
				if (!tokens.every((token) => searchableText.includes(token))) {
					return false
				}
			}

			// Tags filter
			if (filters.tags?.length) {
				if (!item.tags?.some((tag) => filters.tags!.includes(tag))) {
					return false
				}
			}

			return true
		})
	}

	async searchItems(
		query: string,
		options?: { type?: MarketplaceItemType; tags?: string[]; limit?: number },
	): Promise<MarketplaceItem[]> {
		const allItems = await this.getCurrentItems()
		const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
		const filtered = this.filterItems(allItems, {
			type: options?.type,
			search: query,
			tags: options?.tags,
		})

		const score = (item: MarketplaceItem): number => {
			const id = item.id.toLowerCase()
			const name = item.name.toLowerCase()
			const desc = item.description.toLowerCase()
			const tags = (item.tags ?? []).map((t) => t.toLowerCase())
			const triggers = item.type === "skill" ? (item.triggers ?? []).map((t) => t.toLowerCase()) : []
			let pts = 0
			for (const token of tokens) {
				if (id === token || name === token) pts += 10
				else if (id.includes(token) || name.includes(token)) pts += 6
				if (triggers.some((t) => t.includes(token))) pts += 5
				if (tags.some((t) => t.includes(token))) pts += 4
				if (desc.includes(token)) pts += 2
			}
			return pts
		}

		const sorted = [...filtered].sort((a, b) => {
			const diff = score(b) - score(a)
			if (diff !== 0) return diff
			return a.name.localeCompare(b.name)
		})

		const limit = options?.limit ?? 10
		return sorted.slice(0, limit)
	}

	async updateWithFilteredItems(filters: {
		type?: MarketplaceItemType
		search?: string
		tags?: string[]
	}): Promise<MarketplaceItem[]> {
		const allItems = await this.getCurrentItems()

		if (!filters.type && !filters.search && (!filters.tags || filters.tags.length === 0)) {
			return allItems
		}

		return this.filterItems(allItems, filters)
	}

	async installMarketplaceItem(
		item: MarketplaceItem,
		options?: { target?: "global" | "project"; parameters?: Record<string, any>; openDocument?: boolean },
	): Promise<string> {
		const { target = "project", parameters, openDocument = true } = options || {}

		vscode.window.showInformationMessage(t("marketplace:installation.installing", { itemName: item.name }))

		try {
			const result = await this.installer.installItem(item, { target, parameters })
			vscode.window.showInformationMessage(t("marketplace:installation.installSuccess", { itemName: item.name }))

			// Capture telemetry for successful installation
			const telemetryProperties: Record<string, any> = {}
			if (parameters && Object.keys(parameters).length > 0) {
				telemetryProperties.hasParameters = true
				// For MCP items with multiple installation methods, track which one was used
				if (item.type === "mcp" && parameters._selectedIndex !== undefined && Array.isArray(item.content)) {
					const selectedMethod = item.content[parameters._selectedIndex]
					if (selectedMethod && selectedMethod.name) {
						telemetryProperties.installationMethodName = selectedMethod.name
					}
				}
			}

			TelemetryService.instance.capture(TelemetryEventName.MARKETPLACE_ITEM_INSTALLED, {
				itemId: item.id,
				itemType: item.type,
				itemName: item.name,
				target,
				...telemetryProperties,
			})

			if (openDocument) {
				// Open the config file that was modified, optionally at the specific line
				const document = await vscode.workspace.openTextDocument(result.filePath)
				const showOptions: vscode.TextDocumentShowOptions = {}

				if (result.line !== undefined) {
					// Position cursor at the line where content was added
					showOptions.selection = new vscode.Range(result.line - 1, 0, result.line - 1, 0)
				}

				await vscode.window.showTextDocument(document, showOptions)
			}

			return result.filePath
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			vscode.window.showErrorMessage(
				t("marketplace:installation.installError", { itemName: item.name, errorMessage }),
			)
			throw error
		}
	}

	async removeInstalledMarketplaceItem(
		item: MarketplaceItem,
		options?: { target?: "global" | "project" },
	): Promise<void> {
		const { target = "project" } = options || {}

		vscode.window.showInformationMessage(t("marketplace:installation.removing", { itemName: item.name }))

		try {
			await this.installer.removeItem(item, { target })
			vscode.window.showInformationMessage(t("marketplace:installation.removeSuccess", { itemName: item.name }))

			// Capture telemetry for successful removal
			TelemetryService.instance.capture(TelemetryEventName.MARKETPLACE_ITEM_REMOVED, {
				itemId: item.id,
				itemType: item.type,
				itemName: item.name,
				target,
			})
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			vscode.window.showErrorMessage(
				t("marketplace:installation.removeError", { itemName: item.name, errorMessage }),
			)
			throw error
		}
	}

	async cleanup(): Promise<void> {
		// Clear API cache if needed
		this.configLoader.clearCache()
	}

	/**
	 * Get installation metadata by checking config files for installed items
	 */
	async getInstallationMetadata(): Promise<{
		project: Record<string, { type: string }>
		global: Record<string, { type: string }>
	}> {
		const metadata = {
			project: {} as Record<string, { type: string }>,
			global: {} as Record<string, { type: string }>,
		}

		// Check project-level installations
		await this.checkProjectInstallations(metadata.project)

		// Check global-level installations
		await this.checkGlobalInstallations(metadata.global)

		// Include installed skills from SkillsManager when available
		if (this.skillsManager) {
			try {
				await this.skillsManager.whenReady()
				for (const skill of this.skillsManager.getAllSkills()) {
					if (skill.source === "project") {
						metadata.project[skill.name] = { type: "skill" }
					} else {
						metadata.global[skill.name] = { type: "skill" }
					}
				}
			} catch (error) {
				logger.error("Error checking installed skills:", error)
			}
		}

		return metadata
	}

	/**
	 * Check for project-level installed items
	 */
	private async checkProjectInstallations(metadata: Record<string, { type: string }>): Promise<void> {
		const workspaceFolder = vscode.workspace.workspaceFolders?.[0]
		if (!workspaceFolder) {
			return // No workspace, no project installations
		}
		const workspacePath = workspaceFolder.uri.fsPath
		await this.collectInstalled(path.join(workspacePath, ".roomodes"), "mode", metadata)
		await this.collectInstalled(path.join(workspacePath, ".roo", "mcp.json"), "mcp", metadata)
	}

	/**
	 * Check for global-level installed items
	 */
	private async checkGlobalInstallations(metadata: Record<string, { type: string }>): Promise<void> {
		let globalSettingsPath: string
		try {
			globalSettingsPath = await ensureSettingsDirectoryExists(this.context)
		} catch (error) {
			logger.error("Error checking global installations:", error)
			return
		}
		await this.collectInstalled(path.join(globalSettingsPath, GlobalFileNames.customModes), "mode", metadata)
		await this.collectInstalled(getGlobalMcpSettingsPath(globalSettingsPath), "mcp", metadata)
	}

	/**
	 * Adds the mode slugs (a YAML modes file) or MCP server names (a JSON settings file)
	 * found in `filePath` to `metadata`. A missing file adds nothing. A file that cannot
	 * be read or parsed is logged, not passed off as "nothing installed", and the other
	 * files are still checked so the marketplace view keeps working.
	 */
	private async collectInstalled(
		filePath: string,
		type: "mode" | "mcp",
		metadata: Record<string, { type: string }>,
	): Promise<void> {
		let names: string[]
		try {
			const content = await fs.readFile(filePath, "utf-8")
			if (type === "mode") {
				const modes = yaml.parse(content)?.customModes
				names = Array.isArray(modes) ? modes.map((mode) => mode?.slug).filter(Boolean) : []
			} else {
				const servers = JSON.parse(content)?.mcpServers
				names = servers && typeof servers === "object" ? Object.keys(servers) : []
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
				logger.error(`Cannot read installed marketplace items from ${filePath}:`, error)
			}
			return
		}
		for (const name of names) {
			metadata[name] = { type }
		}
	}
}
