import { McpHub, type McpHubProvider } from "./McpHub"

/**
 * Singleton manager for MCP server instances.
 * Ensures only one set of MCP servers runs across all webviews.
 */
export class McpServerManager {
	private static instance: McpHub | null = null
	private static initializationPromise: Promise<McpHub> | null = null

	/**
	 * Get the singleton McpHub instance.
	 * Creates a new instance if one doesn't exist.
	 * Thread-safe implementation using a promise-based lock.
	 */
	static async getInstance(provider: McpHubProvider): Promise<McpHub> {
		// If we already have a live instance, return it
		if (this.instance && !this.instance.disposed) {
			return this.instance
		}
		if (this.instance?.disposed) {
			this.instance = null
		}

		// If initialization is in progress, wait for it
		if (this.initializationPromise) {
			return this.initializationPromise
		}

		// Create a new initialization promise
		this.initializationPromise = (async () => {
			try {
				// Double-check instance in case it was created while we were waiting
				if (!this.instance || this.instance.disposed) {
					const hub = new McpHub(provider)
					// Wait for all MCP servers to finish connecting (or timing out)
					await hub.waitUntilReady()
					this.instance = hub
				}
				return this.instance
			} finally {
				// Clear the initialization promise after completion or error
				this.initializationPromise = null
			}
		})()

		return this.initializationPromise
	}

	/**
	 * Clean up the singleton instance and all its resources.
	 */
	static async cleanup(): Promise<void> {
		const pending = this.initializationPromise
		if (pending) {
			try {
				const hub = await pending
				await hub.dispose()
				if (this.instance === hub) {
					this.instance = null
				}
			} catch {
				// Initialization failed; nothing left to dispose.
			} finally {
				if (this.initializationPromise === pending) {
					this.initializationPromise = null
				}
			}
		}

		if (this.instance) {
			const hub = this.instance
			this.instance = null
			await hub.dispose()
		}
	}
}
