import type { ProviderSettings } from "@tumble-code/types"

import { buildApiHandler, type ApiHandler } from "../../api"
import { BackgroundModelHandler } from "../../api/BackgroundModelHandler"
import { logger } from "../../utils/logging"
import type { ClineProvider } from "../webview/ClineProvider"

export interface CondenseHandlerHost {
	readonly providerRef: WeakRef<ClineProvider>
	readonly api: ApiHandler
}

/**
 * Resolves, caches, invalidates, and cancels a task's context-condensing API handler
 * (the optional background profile wrapped with a fallback to the task's foreground `api`).
 */
export class CondenseHandlerResolver {
	private handler: BackgroundModelHandler | undefined
	private passthrough: BackgroundModelHandler | undefined
	private configId: string | undefined

	constructor(private readonly host: CondenseHandlerHost) {}

	/**
	 * Sync accessor returning the cached handler, or a passthrough wrapper over
	 * the foreground `api` before `getHandler()` has resolved a background profile.
	 */
	getSyncHandler(): ApiHandler {
		if (this.handler) return this.handler
		if (!this.passthrough) {
			this.passthrough = new BackgroundModelHandler({ fallback: this.host.api })
		}
		return this.passthrough
	}

	/**
	 * Resolve and cache the condense handler keyed by `autoCondenseContextApiConfigId`.
	 * Falls back to a passthrough wrapper over the foreground `api` when unset or invalid.
	 */
	async getHandler(): Promise<ApiHandler> {
		const configId = this.host.providerRef.deref()?.getValue("autoCondenseContextApiConfigId")
		if (this.handler && this.configId === configId) {
			return this.handler
		}
		this.handler?.background?.dispose?.()
		const background = await this.resolveBackgroundHandler(configId)
		this.handler = new BackgroundModelHandler({
			background,
			fallback: this.host.api,
			onFallback: ({ error }) => {
				const message = error instanceof Error ? error.message : String(error)
				logger.warn(`[condense] background model failed, falling back to main: ${message}`)
			},
		})
		this.configId = configId
		this.passthrough = undefined
		return this.handler
	}

	/** Sever an in-flight background condense request (foreground fallback is cancelled by the caller). */
	cancelRequest(destroyClient = false): void {
		this.handler?.background?.cancelRequest?.(destroyClient)
	}

	/** Dispose any cached background handler and clear the cache (e.g. on profile switch or task dispose). */
	invalidate(): void {
		this.handler?.background?.dispose?.()
		this.handler = undefined
		this.configId = undefined
		this.passthrough = undefined
	}

	dispose(): void {
		this.invalidate()
	}

	private async resolveBackgroundHandler(id: string | undefined): Promise<ApiHandler | undefined> {
		const provider = this.host.providerRef.deref()
		if (!id || !provider) return undefined
		try {
			const { name: _name, ...profile } = await provider.providerSettingsManager.getProfile({ id })
			const handler = buildApiHandler(profile as ProviderSettings)
			try {
				const bgWindow = handler.getModel().info.contextWindow
				const fgWindow = this.host.api.getModel().info.contextWindow
				if (typeof bgWindow === "number" && typeof fgWindow === "number" && bgWindow > 0 && fgWindow > 0) {
					if (bgWindow < fgWindow * 0.25) {
						logger.warn(
							`[condense] background profile "${_name ?? id}" has a context window of ${bgWindow} ` +
								`tokens vs the foreground model's ${fgWindow}. Condense fires near the ` +
								`foreground window, so this background model will routinely reject the ` +
								`payload (400) and fall back to the foreground — defeating the cost ` +
								`savings. Consider a background model with a larger context window.`,
						)
					}
				}
			} catch (error) {
				logger.debug(`[condense] background profile capability read failed: ${String(error)}`, {
					ctx: "Task",
				})
			}
			return handler
		} catch (error) {
			logger.warn(
				`[condense] failed to load background profile ${id}, falling back to foreground: ${
					error instanceof Error ? error.message : String(error)
				}`,
			)
			return undefined
		}
	}
}
