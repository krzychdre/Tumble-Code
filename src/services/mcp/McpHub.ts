import * as vscode from "vscode"
import delay from "delay"

import type { McpResourceResponse, McpServer, McpToolCallResponse, ExtensionMessage } from "@tumble-code/types"
import { SETTINGS_DEFAULTS } from "@tumble-code/types"

import { t } from "../../i18n"

import { getWorkspacePath } from "../../utils/path"

import { type McpConfigSource, type McpServerConfig, validateServerConfig } from "./mcpConfigSchema"
import { McpConfigStore } from "./McpConfigStore"
import { McpConfigWatcher, type McpWatcherFactory, vscodeWatcherFactory } from "./McpConfigWatcher"
import { logMcpError, type McpConnection, McpConnectionManager } from "./McpConnectionManager"
import { McpToolCatalog, type McpRequestOptions } from "./McpToolCatalog"
import { ProjectMcpTrust, type ProjectServerLaunch } from "./ProjectMcpTrust"
import { logger } from "../../utils/logging"

export { type McpConnection } from "./McpConnectionManager"

/**
 * The part of the provider (ClineProvider) the hub and McpServerManager use.
 * Services depend on this instead of the ClineProvider class so the MCP layer
 * does not import the webview layer.
 */
export interface McpHubProvider {
	readonly cwd: string
	readonly context: vscode.ExtensionContext
	ensureSettingsDirectoryExists(): Promise<string>
	getState(): Promise<{ mcpEnabled?: boolean }>
	postMessageToWebview(message: ExtensionMessage): Promise<void>
	/** True once the provider (its webview) is closed; such a provider gets no more messages. */
	readonly isDisposed?: boolean
}

export interface McpHubOptions {
	/** Where the settings-file watchers come from; the VS Code API by default, a fake in tests. */
	watcherFactory?: McpWatcherFactory
	/** Asks whether to start project servers not agreed to yet; a modal dialog by default. */
	confirmProjectServers?: (configPath: string, servers: ProjectServerLaunch[]) => Promise<boolean>
}

/** Asks, in a modal dialog naming the file and every command, whether to start a project's servers. */
async function confirmProjectServersInDialog(configPath: string, servers: ProjectServerLaunch[]): Promise<boolean> {
	const start = t("mcp:trust.start")
	const answer = await vscode.window.showWarningMessage(
		t("mcp:trust.question", { path: configPath }),
		{ modal: true, detail: servers.map((server) => `${server.name}: ${server.launch}`).join("\n") },
		start,
	)
	return answer === start
}

/**
 * The MCP facade the rest of the extension talks to. It reads and watches the
 * settings files (McpConfigStore, McpConfigWatcher) and pushes the server list
 * to the webview; the connections live in McpConnectionManager and what the
 * servers offer in McpToolCatalog.
 */
export class McpHub {
	// The provider that created the hub (usually the sidebar); used until a client registers.
	private providerRef: WeakRef<McpHubProvider>
	private isDisposed: boolean = false

	/** True once dispose() has run. */
	public get disposed(): boolean {
		return this.isDisposed
	}
	// Every provider (sidebar, editor tabs) using the hub; the hub is disposed when the last one leaves.
	private readonly clients = new Set<McpHubProvider>()
	private readonly serverChangeListeners = new Set<() => void>()
	private initializationPromise: Promise<void>
	private readonly configStore: McpConfigStore
	private readonly configWatcher: McpConfigWatcher
	private readonly connectionManager: McpConnectionManager
	private readonly toolCatalog: McpToolCatalog
	private readonly projectTrust: ProjectMcpTrust

	constructor(provider: McpHubProvider, options: McpHubOptions = {}) {
		this.providerRef = new WeakRef(provider)
		this.configStore = new McpConfigStore({
			settingsDirectory: async () => {
				const provider = this.liveProvider()
				if (!provider) {
					throw new Error("Provider not available")
				}
				return provider.ensureSettingsDirectoryExists()
			},
			workspacePath: () => this.workspacePath(),
		})
		this.projectTrust = new ProjectMcpTrust({
			store: () => this.liveProvider()?.context?.globalState,
			isWorkspaceTrusted: () => vscode.workspace.isTrusted !== false,
			confirm: options.confirmProjectServers ?? confirmProjectServersInDialog,
		})
		this.connectionManager = new McpConnectionManager({
			clientVersion: () => this.liveProvider()?.context.extension?.packageJSON?.version ?? "1.0.0",
			isMcpEnabled: () => this.isMcpEnabled(),
			notifyServerChanges: () => this.notifyWebviewOfServerChanges(),
			fetchCapabilities: (name, source) => this.toolCatalog.fetchCapabilities(name, source),
		})
		this.toolCatalog = new McpToolCatalog({
			findConnection: (name, source) => this.connectionManager.findConnection(name, source),
			configStore: this.configStore,
			notifyServerChanges: () => this.notifyWebviewOfServerChanges(),
		})
		this.configWatcher = new McpConfigWatcher(
			options.watcherFactory ?? vscodeWatcherFactory,
			(filePath) => this.configStore.isWriteGuardUp(filePath),
			{
				onConfigFileChanged: (filePath, source) => this.handleConfigFileChange(filePath, source),
				onProjectConfigDeleted: () => this.handleProjectConfigDeleted(),
				onWorkspaceFoldersChanged: async () => {
					await this.updateProjectMcpServers()
					this.watchProjectMcpFile()
				},
			},
		)
		this.watchMcpSettingsFile().catch((error) => logger.error(error))
		this.watchProjectMcpFile()
		this.configWatcher.watchWorkspaceFolders()
		this.initializationPromise = Promise.all([
			this.initializeGlobalMcpServers(),
			this.initializeProjectMcpServers(),
		]).then(() => {})
	}

	/**
	 * The live connections. The array is replaced, not mutated, when a server
	 * goes; assigning it (tests do) replaces the manager's array.
	 */
	get connections(): McpConnection[] {
		return this.connectionManager.connections
	}

	set connections(connections: McpConnection[]) {
		this.connectionManager.connections = connections
	}

	/** True while servers are being (re)connected. */
	get isConnecting(): boolean {
		return this.connectionManager.isConnecting
	}

	set isConnecting(isConnecting: boolean) {
		this.connectionManager.isConnecting = isConnecting
	}

	/**
	 * Waits until all MCP servers have finished their initial connection attempts.
	 * Each server individually handles its own timeout, so this will not block indefinitely.
	 */
	async waitUntilReady(): Promise<void> {
		await this.initializationPromise
	}
	/**
	 * Registers a client (e.g., ClineProvider) using this hub. Every registered
	 * client's webview gets the server list when it changes.
	 */
	public registerClient(provider: McpHubProvider): void {
		this.clients.add(provider)
	}

	/**
	 * Unregisters a client. When the last client leaves, disposes the hub.
	 */
	public async unregisterClient(provider: McpHubProvider): Promise<void> {
		this.clients.delete(provider)

		if (this.clients.size === 0) {
			logger.info("McpHub: Last client unregistered. Disposing hub.")
			await this.dispose()
		}
	}

	/**
	 * The provider to read settings and context from: the creator while it is
	 * open, else any open registered client (the creator can be closed first).
	 */
	private liveProvider(): McpHubProvider | undefined {
		const creator = this.providerRef.deref()
		if (creator && !creator.isDisposed) {
			return creator
		}
		for (const client of this.clients) {
			if (!client.isDisposed) {
				return client
			}
		}
		return creator
	}

	/** The webviews to push the server list to: every open client, or the creator before any registered. */
	private webviewTargets(): McpHubProvider[] {
		const clients = [...this.clients].filter((client) => !client.isDisposed)
		if (clients.length > 0) {
			return clients
		}
		const creator = this.providerRef.deref()
		return creator && !creator.isDisposed ? [creator] : []
	}

	/** A settings file changed on disk (debounced by McpConfigWatcher): apply it. */
	private async handleConfigFileChange(filePath: string, source: McpConfigSource): Promise<void> {
		try {
			const servers = await this.readValidatedServers(filePath)
			if (servers) {
				await this.updateServerConnections(await this.startable(servers, source, filePath), source)
			}
		} catch (error) {
			// Check if the error is because the file doesn't exist
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && source === "project") {
				await this.handleProjectConfigDeleted()
			} else {
				logMcpError(t("mcp:errors.failed_update_project"), error)
			}
		}
	}

	/** The project file is gone: disconnect and remove all project servers. */
	private async handleProjectConfigDeleted(): Promise<void> {
		await this.cleanupProjectMcpServers()
		await this.notifyWebviewOfServerChanges()
		vscode.window.showInformationMessage(t("mcp:info.project_config_deleted"))
	}

	/**
	 * Reads a settings file and returns its servers. Invalid JSON or a schema
	 * failure is shown to the user and returns undefined; read errors throw.
	 */
	private async readValidatedServers(filePath: string): Promise<Record<string, McpServerConfig> | undefined> {
		const result = await this.configStore.readValidated(filePath)
		switch (result.status) {
			case "valid":
				return result.servers
			case "invalid-json": {
				const errorMessage = t("mcp:errors.invalid_settings_syntax")
				logger.error(errorMessage, result.error)
				vscode.window.showErrorMessage(errorMessage)
				return undefined
			}
			case "invalid-schema":
				logger.error(`Invalid MCP settings format in ${filePath}:`, result.errorMessages)
				vscode.window.showErrorMessage(
					t("mcp:errors.invalid_settings_validation", { errorMessages: result.errorMessages }),
				)
				return undefined
		}
	}

	/** Watches the project file of the current workspace, when there is a workspace folder. */
	private watchProjectMcpFile(): void {
		this.configWatcher.watchProjectFile(
			vscode.workspace.workspaceFolders?.length ? this.workspacePath() : undefined,
		)
	}

	private workspacePath(): string {
		return this.liveProvider()?.cwd ?? getWorkspacePath()
	}

	private async watchMcpSettingsFile(): Promise<void> {
		this.configWatcher.watchGlobalFile(await this.configStore.getGlobalPath())
	}

	private async updateProjectMcpServers(): Promise<void> {
		try {
			const projectMcpPath = await this.configStore.getProjectPath()
			if (!projectMcpPath) return

			const servers = await this.readValidatedServers(projectMcpPath)
			if (servers) {
				await this.updateServerConnections(await this.startable(servers, "project", projectMcpPath), "project")
			}
		} catch (error) {
			logMcpError(t("mcp:errors.failed_update_project"), error)
		}
	}

	private async cleanupProjectMcpServers(): Promise<void> {
		// Disconnect and remove all project MCP servers
		const projectConnections = this.connections.filter((conn) => conn.server.source === "project")

		for (const conn of projectConnections) {
			await this.deleteConnection(conn.server.name, "project")
		}

		// Clear project servers from the connections list
		await this.updateServerConnections({}, "project", false)
	}

	getServers(): McpServer[] {
		return this.connectionManager.getServers()
	}

	getAllServers(): McpServer[] {
		return this.connectionManager.getAllServers()
	}

	/** The global settings file; created with an empty server list when missing. */
	async getMcpSettingsFilePath(): Promise<string> {
		return this.configStore.getGlobalPath()
	}

	private async initializeMcpServers(source: McpConfigSource): Promise<void> {
		try {
			const configPath = await this.configStore.getPath(source)
			if (!configPath) {
				return
			}

			const result = await this.configStore.readValidated(configPath)
			if (result.status === "valid") {
				// Pass all servers including disabled ones - they'll be handled in updateServerConnections
				await this.updateServerConnections(
					await this.startable(result.servers, source, configPath),
					source,
					false,
				)
			} else if (result.status === "invalid-schema") {
				const { errorMessages } = result
				logger.error(`Invalid ${source} MCP settings format:`, errorMessages)
				vscode.window.showErrorMessage(t("mcp:errors.invalid_settings_validation", { errorMessages }))

				if (source === "global") {
					// Still try to connect with the raw config, but show warnings
					try {
						await this.updateServerConnections(result.raw.mcpServers || {}, source, false)
					} catch (error) {
						logMcpError(`Failed to initialize ${source} MCP servers with raw config`, error)
					}
				}
			} else {
				const errorMessage = t("mcp:errors.invalid_settings_syntax")
				logger.error(errorMessage, result.error)
				vscode.window.showErrorMessage(errorMessage)
			}
		} catch (error) {
			logMcpError(`Failed to initialize ${source} MCP servers`, error)
		}
	}

	/**
	 * The servers of a settings file that may start. Global servers all may;
	 * a project server only once the user agreed to what it runs (ProjectMcpTrust).
	 */
	private async startable(
		servers: Record<string, any>,
		source: McpConfigSource,
		configPath: string,
	): Promise<Record<string, any>> {
		if (source !== "project") {
			return servers
		}
		const allowed = await this.projectTrust.filter(configPath, servers)
		const withheld = Object.keys(servers).filter((name) => !(name in allowed))
		if (withheld.length > 0) {
			logger.info(`[McpHub] Project MCP servers not started, not trusted: ${withheld.join(", ")}`)
		}
		return allowed
	}

	private async initializeGlobalMcpServers(): Promise<void> {
		await this.initializeMcpServers("global")
	}

	// Initialize project-level MCP servers
	private async initializeProjectMcpServers(): Promise<void> {
		await this.initializeMcpServers("project")
	}

	/**
	 * Checks if MCP is globally enabled
	 * @returns Promise<boolean> indicating if MCP is enabled
	 */
	private async isMcpEnabled(): Promise<boolean> {
		const provider = this.liveProvider()
		if (!provider) {
			return true // Default to enabled if provider is not available
		}
		const state = await provider.getState()
		return state.mcpEnabled ?? SETTINGS_DEFAULTS.mcpEnabled
	}

	/**
	 * Find a connection by sanitized server name (see McpConnectionManager).
	 * @returns The original server name if found, or null if no match
	 */
	public findServerNameBySanitizedName(sanitizedServerName: string): string | null {
		return this.connectionManager.findServerNameBySanitizedName(sanitizedServerName)
	}

	async deleteConnection(name: string, source?: McpConfigSource): Promise<void> {
		await this.connectionManager.deleteConnection(name, source)
	}

	async updateServerConnections(
		newServers: Record<string, any>,
		source: McpConfigSource = "global",
		manageConnectingState: boolean = true,
	): Promise<void> {
		await this.connectionManager.updateServerConnections(newServers, source, manageConnectingState)
	}

	async restartConnection(serverName: string, source?: McpConfigSource): Promise<void> {
		await this.connectionManager.restartConnection(serverName, source)
	}

	public async refreshAllConnections(): Promise<void> {
		if (this.isConnecting) {
			return
		}

		// Check if MCP is globally enabled
		const mcpEnabled = await this.isMcpEnabled()
		if (!mcpEnabled) {
			// Clear all existing connections
			await this.connectionManager.deleteAllConnections()

			// Still initialize servers to track them, but they won't connect
			await this.initializeMcpServers("global")
			await this.initializeMcpServers("project")

			await this.notifyWebviewOfServerChanges()
			return
		}

		this.isConnecting = true

		try {
			// Clear all existing connections first
			await this.connectionManager.deleteAllConnections()

			// Re-initialize all servers from scratch
			// This ensures proper initialization including fetching tools, resources, etc.
			await this.initializeMcpServers("global")
			await this.initializeMcpServers("project")

			await delay(100)

			await this.notifyWebviewOfServerChanges()
		} catch (error) {
			logMcpError("Failed to refresh MCP servers", error)
		} finally {
			this.isConnecting = false
		}
	}

	public onDidChangeServers(listener: () => void): { dispose(): void } {
		this.serverChangeListeners.add(listener)
		return {
			dispose: () => {
				this.serverChangeListeners.delete(listener)
			},
		}
	}

	private async notifyWebviewOfServerChanges(): Promise<void> {
		// A disposed hub (and the transports it closed) pushes nothing more.
		if (this.isDisposed) {
			return
		}

		for (const listener of this.serverChangeListeners) {
			try {
				listener()
			} catch (error) {
				logger.error("[McpHub] Error in server change listener:", error)
			}
		}

		// Server order as written in the settings files
		const globalServerOrder = await this.configStore.readServerOrder("global")
		const projectServerOrder = await this.configStore.readServerOrder("project")

		// Sort connections: first project servers in their defined order, then global servers in their defined order
		// This ensures that when servers have the same name, project servers are prioritized
		const sortedConnections = [...this.connections].sort((a, b) => {
			const aIsGlobal = a.server.source === "global" || !a.server.source
			const bIsGlobal = b.server.source === "global" || !b.server.source

			// If both are global or both are project, sort by their respective order
			if (aIsGlobal && bIsGlobal) {
				const indexA = globalServerOrder.indexOf(a.server.name)
				const indexB = globalServerOrder.indexOf(b.server.name)
				return indexA - indexB
			} else if (!aIsGlobal && !bIsGlobal) {
				const indexA = projectServerOrder.indexOf(a.server.name)
				const indexB = projectServerOrder.indexOf(b.server.name)
				return indexA - indexB
			}

			// Project servers come before global servers (reversed from original)
			return aIsGlobal ? 1 : -1
		})

		// Send sorted servers to every open webview (sidebar and editor tabs), not only
		// the one that created the hub; otherwise a tab's MCP switches show stale state.
		const targets = this.webviewTargets()

		if (targets.length === 0) {
			logger.error("[McpHub] No open provider - cannot send mcpServers message to webview")
			return
		}

		const message = {
			type: "mcpServers" as const,
			mcpServers: sortedConnections.map((connection) => connection.server),
		}

		// One webview failing must not keep the others stale.
		await Promise.all(
			targets.map(async (target) => {
				try {
					await target.postMessageToWebview(message)
				} catch (error) {
					logger.error("[McpHub] Error calling postMessageToWebview:", error)
				}
			}),
		)
	}

	/** The connection for `serverName`; the error names the source when the caller gave one. */
	private requireConnection(serverName: string, source?: McpConfigSource): McpConnection {
		const connection = this.connectionManager.findConnection(serverName, source)
		if (!connection) {
			throw new Error(`Server ${serverName}${source ? ` with source ${source}` : ""} not found`)
		}
		return connection
	}

	/** The settings file a server lives in; a server without a recorded source is global. */
	private serverSource(connection: McpConnection): McpConfigSource {
		return connection.server.source || "global"
	}

	public async toggleServerDisabled(serverName: string, disabled: boolean, source?: McpConfigSource): Promise<void> {
		try {
			const connection = this.requireConnection(serverName, source)
			const serverSource = this.serverSource(connection)
			// Update the server config in the appropriate file
			await this.updateServerConfig(serverName, { disabled }, serverSource)

			// Update the connection object
			connection.server.disabled = disabled

			// If disabling a connected server, disconnect it
			if (disabled && connection.server.status === "connected") {
				// deleteConnection also closes the server's file watchers
				await this.deleteConnection(serverName, serverSource)
				// Re-add as a disabled connection
				// Re-read config from file to get updated disabled state
				const updatedConfig = await this.readServerConfigFromFile(serverName, serverSource)
				await this.connectionManager.connectToServer(serverName, updatedConfig, serverSource)
			} else if (!disabled && connection.server.status === "disconnected") {
				// If enabling a disabled server, connect it
				// Re-read config from file to get updated disabled state
				const updatedConfig = await this.readServerConfigFromFile(serverName, serverSource)
				if (serverSource === "project" && !(await this.mayStartProjectServer(serverName, updatedConfig))) {
					connection.server.disabled = true
					await this.notifyWebviewOfServerChanges()
					return
				}
				await this.deleteConnection(serverName, serverSource)
				// When re-enabling, file watchers will be set up in connectToServer
				await this.connectionManager.connectToServer(serverName, updatedConfig, serverSource)
			} else if (connection.server.status === "connected") {
				// Only refresh capabilities if connected; a failure here is not worth failing the toggle
				try {
					Object.assign(connection.server, await this.toolCatalog.fetchCapabilities(serverName, serverSource))
				} catch (error) {
					logger.error(`Failed to refresh capabilities for ${serverName}:`, error)
				}
			}

			await this.notifyWebviewOfServerChanges()
		} catch (error) {
			logMcpError(`Failed to update server ${serverName} state`, error)
			throw error
		}
	}

	/** Whether the project server `serverName` with this (validated) config may start; asks when not agreed to yet. */
	private async mayStartProjectServer(serverName: string, config: McpServerConfig): Promise<boolean> {
		const configPath = await this.configStore.getProjectPath()
		if (!configPath) {
			return false
		}
		const allowed = await this.startable({ [serverName]: config }, "project", configPath)
		return serverName in allowed
	}

	/**
	 * Helper method to read a server's configuration from the appropriate settings file
	 * @param serverName The name of the server to read
	 * @param source Whether to read from the global or project config
	 * @returns The validated server configuration
	 */
	private async readServerConfigFromFile(
		serverName: string,
		source: McpConfigSource = "global",
	): Promise<McpServerConfig> {
		const { config } = await this.configStore.readForUpdate(source)

		if (!config.mcpServers[serverName]) {
			throw new Error(`Server ${serverName} not found in config`)
		}

		// Validate and return the server config
		return validateServerConfig(config.mcpServers[serverName], serverName)
	}

	/**
	 * Helper method to update a server's configuration in the appropriate settings file
	 * @param serverName The name of the server to update
	 * @param configUpdate The configuration updates to apply
	 * @param source Whether to update the global or project config
	 */
	private async updateServerConfig(
		serverName: string,
		configUpdate: Record<string, any>,
		source: McpConfigSource = "global",
	): Promise<void> {
		const { path: configPath, config } = await this.configStore.readForUpdate(source)

		if (!config.mcpServers[serverName]) {
			config.mcpServers[serverName] = {}
		}

		// Create a new server config object to ensure clean structure
		const serverConfig = {
			...config.mcpServers[serverName],
			...configUpdate,
		}

		// Ensure required fields exist
		if (!serverConfig.alwaysAllow) {
			serverConfig.alwaysAllow = []
		}

		config.mcpServers[serverName] = serverConfig

		// Write the entire config back
		await this.configStore.write(configPath, { mcpServers: config.mcpServers })
	}

	public async updateServerTimeout(serverName: string, timeout: number, source?: McpConfigSource): Promise<void> {
		try {
			const connection = this.requireConnection(serverName, source)

			// Update the server config in the appropriate file
			await this.updateServerConfig(serverName, { timeout }, this.serverSource(connection))

			try {
				const currentConfig = JSON.parse(connection.server.config)
				connection.server.config = JSON.stringify({ ...currentConfig, timeout })
			} catch {
				connection.server.config = JSON.stringify({ timeout })
			}

			await this.notifyWebviewOfServerChanges()
		} catch (error) {
			logMcpError(`Failed to update server ${serverName} timeout settings`, error)
			throw error
		}
	}

	public async deleteServer(serverName: string, source?: McpConfigSource): Promise<void> {
		try {
			const connection = this.requireConnection(serverName, source)
			const serverSource = this.serverSource(connection)
			const { path: configPath, config } = await this.configStore.readForUpdate(serverSource)

			// Remove the server from the settings
			if (config.mcpServers[serverName]) {
				delete config.mcpServers[serverName]

				// Write the entire config back
				await this.configStore.write(configPath, { mcpServers: config.mcpServers })

				await this.updateServerConnections(
					await this.startable(config.mcpServers, serverSource, configPath),
					serverSource,
				)

				vscode.window.showInformationMessage(t("mcp:info.server_deleted", { serverName }))
			} else {
				vscode.window.showWarningMessage(t("mcp:info.server_not_found", { serverName }))
			}
		} catch (error) {
			logMcpError(`Failed to delete MCP server ${serverName}`, error)
			throw error
		}
	}

	async readResource(
		serverName: string,
		uri: string,
		source?: McpConfigSource,
		options?: McpRequestOptions,
	): Promise<McpResourceResponse> {
		return this.toolCatalog.readResource(serverName, uri, source, options)
	}

	async callTool(
		serverName: string,
		toolName: string,
		toolArguments?: Record<string, unknown>,
		source?: McpConfigSource,
		options?: McpRequestOptions,
	): Promise<McpToolCallResponse> {
		return this.toolCatalog.callTool(serverName, toolName, toolArguments, source, options)
	}

	async toggleToolAlwaysAllow(
		serverName: string,
		source: McpConfigSource,
		toolName: string,
		shouldAllow: boolean,
	): Promise<void> {
		await this.toolCatalog.toggleToolAlwaysAllow(serverName, source, toolName, shouldAllow)
	}

	async toggleToolEnabledForPrompt(
		serverName: string,
		source: McpConfigSource,
		toolName: string,
		isEnabled: boolean,
	): Promise<void> {
		await this.toolCatalog.toggleToolEnabledForPrompt(serverName, source, toolName, isEnabled)
	}

	/**
	 * Handles enabling/disabling MCP globally
	 * @param enabled Whether MCP should be enabled or disabled
	 * @returns Promise<void>
	 */
	async handleMcpEnabledChange(enabled: boolean): Promise<void> {
		if (!enabled) {
			// If MCP is being disabled, disconnect all servers with error handling
			const existingConnections = [...this.connections]
			const disconnectionErrors: Array<{ serverName: string; error: string }> = []

			for (const conn of existingConnections) {
				try {
					await this.deleteConnection(conn.server.name, conn.server.source)
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : String(error)
					disconnectionErrors.push({
						serverName: conn.server.name,
						error: errorMessage,
					})
					logger.error(`Failed to disconnect MCP server ${conn.server.name}: ${errorMessage}`)
				}
			}

			// If there were errors, notify the user
			if (disconnectionErrors.length > 0) {
				const errorSummary = disconnectionErrors.map((e) => `${e.serverName}: ${e.error}`).join("\n")
				vscode.window.showWarningMessage(
					t("mcp:errors.disconnect_servers_partial", {
						count: disconnectionErrors.length,
						errors: errorSummary,
					}),
				)
			}

			// Re-initialize servers to track them in disconnected state
			try {
				await this.refreshAllConnections()
			} catch (error) {
				logger.error(`Failed to refresh MCP connections after disabling: ${error}`)
				vscode.window.showErrorMessage(t("mcp:errors.refresh_after_disable"))
			}
		} else {
			// If MCP is being enabled, reconnect all servers
			try {
				await this.refreshAllConnections()
			} catch (error) {
				logger.error(`Failed to refresh MCP connections after enabling: ${error}`)
				vscode.window.showErrorMessage(t("mcp:errors.refresh_after_enable"))
			}
		}
	}

	async dispose(): Promise<void> {
		// Prevent multiple disposals
		if (this.isDisposed) {
			return
		}

		this.isDisposed = true

		// Stop the settings-file watchers (and their pending debounce timers) and the write guard timer
		this.configWatcher.dispose()
		this.configStore.dispose()
		// Closes the server file watchers and every connection; a connect still
		// in flight leaves nothing behind.
		await this.connectionManager.dispose()
		this.serverChangeListeners.clear()
		this.clients.clear()
	}
}
