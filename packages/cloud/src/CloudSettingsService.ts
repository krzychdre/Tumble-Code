import EventEmitter from "events"

import type { ExtensionContext } from "vscode"

import { z } from "zod"

import {
	type SettingsService,
	type SettingsServiceEvents,
	type AuthService,
	type AuthState,
	type UserFeatures,
	type UserSettingsConfig,
	type UserSettingsData,
	OrganizationAllowList,
	OrganizationSettings,
	organizationSettingsSchema,
	userSettingsDataSchema,
	ORGANIZATION_ALLOW_ALL,
} from "@tumble-code/types"

import { getTumbleCodeApiUrl } from "./config.js"
import { RefreshTimer } from "./RefreshTimer.js"

const ORGANIZATION_SETTINGS_CACHE_KEY = "organization-settings"
const ORGANIZATION_SETTINGS_ORG_ID_CACHE_KEY = "organization-settings-org-id"
const USER_SETTINGS_CACHE_KEY = "user-settings"

const parseExtensionSettingsResponse = (data: unknown) => {
	const shapeResult = z.object({ organization: z.unknown(), user: z.unknown() }).safeParse(data)

	if (!shapeResult.success) {
		return { success: false, error: shapeResult.error } as const
	}

	const orgResult = organizationSettingsSchema.safeParse(shapeResult.data.organization)

	if (!orgResult.success) {
		return { success: false, error: orgResult.error } as const
	}

	const userResult = userSettingsDataSchema.safeParse(shapeResult.data.user)

	if (!userResult.success) {
		return { success: false, error: userResult.error } as const
	}

	return {
		success: true,
		data: { organization: orgResult.data, user: userResult.data },
	} as const
}

export class CloudSettingsService extends EventEmitter<SettingsServiceEvents> implements SettingsService {
	private context: ExtensionContext
	private authService: AuthService
	private settings: OrganizationSettings | undefined = undefined
	private settingsOrganizationId: string | null = null
	private userSettings: UserSettingsData | undefined = undefined
	private fetchGeneration = 0
	private timer: RefreshTimer
	private authStateListener?: (data: { state: AuthState; previousState: AuthState }) => void
	private log: (...args: unknown[]) => void

	constructor(context: ExtensionContext, authService: AuthService, log?: (...args: unknown[]) => void) {
		super()

		this.context = context
		this.authService = authService
		this.log = log || console.log

		this.timer = new RefreshTimer({
			callback: async () => {
				return await this.fetchSettings()
			},
			successInterval: 3_600_000,
			initialBackoffMs: 1000,
			maxBackoffMs: 3_600_000,
		})
	}

	public async initialize(): Promise<void> {
		this.loadCachedSettings()

		// Clear cached settings if we have missed a log out.
		if (this.authService.getState() == "logged-out" && (this.settings || this.userSettings)) {
			await this.removeSettings()
		}

		this.authStateListener = async (data: { state: AuthState; previousState: AuthState }) => {
			try {
				if (data.state === "active-session") {
					this.fetchGeneration++
					this.timer.start()
				} else if (data.state === "logged-out") {
					this.fetchGeneration++
					this.timer.stop()
					await this.removeSettings()
				} else if (data.previousState === "active-session") {
					this.fetchGeneration++
					this.timer.stop()
				}
			} catch (error) {
				this.log(`[cloud-settings] error processing auth-state-changed: ${error}`, error)
			}
		}
		this.authService.on("auth-state-changed", this.authStateListener)

		if (this.authService.hasActiveSession()) {
			this.timer.start()
		}
	}

	private async fetchSettings(): Promise<boolean> {
		const token = this.authService.getSessionToken()

		if (!token) {
			return false
		}

		const generation = ++this.fetchGeneration
		const currentOrgId = this.authService.getStoredOrganizationId() ?? null

		try {
			const response = await fetch(`${getTumbleCodeApiUrl()}/api/extension-settings`, {
				headers: {
					Authorization: `Bearer ${token}`,
				},
				signal: AbortSignal.timeout(30_000),
			})

			if (!response.ok) {
				this.log("[cloud-settings] Failed to fetch extension settings:", response.status, response.statusText)
				return false
			}

			const data = await response.json()
			const result = parseExtensionSettingsResponse(data)

			if (!result.success) {
				this.log("[cloud-settings] Invalid extension settings format:", result.error)
				return false
			}

			// Ignore stale responses invalidated by a newer fetch, auth transition,
			// logout (including on a personal account), or org switch (including A -> B -> A).
			const activeOrgId = this.authService.getStoredOrganizationId() ?? null
			if (
				generation !== this.fetchGeneration ||
				activeOrgId !== currentOrgId ||
				this.authService.getState() === "logged-out"
			) {
				return false
			}

			const { organization: newOrgSettings, user: newUserSettings } = result.data

			const orgIdChanged = this.settingsOrganizationId !== currentOrgId

			let orgChanged = false
			let userChanged = false

			// Check for organization settings changes (including switching orgs with the same version)
			if (!this.settings || orgIdChanged || this.settings.version !== newOrgSettings.version) {
				this.settings = newOrgSettings
				this.settingsOrganizationId = currentOrgId
				orgChanged = true
			}

			// Check for user settings changes
			if (!this.userSettings || this.userSettings.version !== newUserSettings.version) {
				this.userSettings = newUserSettings
				userChanged = true
			}

			// Emit a single event and cache the new settings when either changed
			if (orgChanged || userChanged) {
				this.emit("settings-updated", {} as Record<string, never>)
				await this.cacheSettings()
			}

			return true
		} catch (error) {
			this.log("[cloud-settings] Error fetching extension settings:", error)
			return false
		}
	}

	private async cacheSettings(): Promise<void> {
		// Store settings in separate globalState values
		if (this.settings) {
			await this.context.globalState.update(ORGANIZATION_SETTINGS_CACHE_KEY, this.settings)
			await this.context.globalState.update(ORGANIZATION_SETTINGS_ORG_ID_CACHE_KEY, this.settingsOrganizationId)
		}

		if (this.userSettings) {
			await this.context.globalState.update(USER_SETTINGS_CACHE_KEY, this.userSettings)
		}
	}

	private loadCachedSettings(): void {
		// Load settings from separate globalState values.
		// Require an explicit cached org-id (including `null` for personal accounts)
		// so legacy cached org settings without an owner never leak into a personal
		// account on upgrade.
		const cachedOrg = this.context.globalState.get<OrganizationSettings>(ORGANIZATION_SETTINGS_CACHE_KEY)
		const rawCachedOrgId = this.context.globalState.get<string | null>(ORGANIZATION_SETTINGS_ORG_ID_CACHE_KEY)
		const currentOrgId = this.authService.getStoredOrganizationId() ?? null

		if (cachedOrg && rawCachedOrgId !== undefined && rawCachedOrgId === currentOrgId) {
			this.settings = cachedOrg
			this.settingsOrganizationId = rawCachedOrgId
		} else {
			this.settings = undefined
			this.settingsOrganizationId = null
		}

		this.userSettings = this.context.globalState.get<UserSettingsData>(USER_SETTINGS_CACHE_KEY)
	}

	public getAllowList(): OrganizationAllowList {
		return this.settings?.allowList || ORGANIZATION_ALLOW_ALL
	}

	public getSettings(): OrganizationSettings | undefined {
		return this.settings
	}

	public getUserSettings(): UserSettingsData | undefined {
		return this.userSettings
	}

	public getUserFeatures(): UserFeatures {
		return this.userSettings?.features || {}
	}

	public getUserSettingsConfig(): UserSettingsConfig {
		return this.userSettings?.settings || {}
	}

	public async updateUserSettings(settings: Partial<UserSettingsConfig>): Promise<boolean> {
		const token = this.authService.getSessionToken()

		if (!token) {
			this.log("[cloud-settings] No session token available for updating user settings")
			return false
		}

		try {
			const currentVersion = this.userSettings?.version
			const requestBody: {
				settings: Partial<UserSettingsConfig>
				version?: number
			} = {
				settings,
			}

			// Include current version for optimistic locking if we have cached settings
			if (currentVersion !== undefined) {
				requestBody.version = currentVersion
			}

			const response = await fetch(`${getTumbleCodeApiUrl()}/api/user-settings`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${token}`,
				},
				body: JSON.stringify(requestBody),
				signal: AbortSignal.timeout(30_000),
			})

			if (!response.ok) {
				if (response.status === 409) {
					this.log(
						"[cloud-settings] Version conflict when updating user settings - settings may have been updated elsewhere",
					)
					void this.fetchSettings()
				} else {
					this.log("[cloud-settings] Failed to update user settings:", response.status, response.statusText)
				}
				return false
			}

			const updatedUserSettings = await response.json()
			const result = userSettingsDataSchema.safeParse(updatedUserSettings)

			if (!result.success) {
				this.log("[cloud-settings] Invalid user settings response format:", result.error)
				return false
			}

			if (!this.userSettings || result.data.version > this.userSettings.version) {
				this.userSettings = result.data
				await this.cacheSettings()
				this.emit("settings-updated", {} as Record<string, never>)
			}

			return true
		} catch (error) {
			this.log("[cloud-settings] Error updating user settings:", error)
			return false
		}
	}

	public isTaskSyncEnabled(): boolean {
		// Org settings take precedence
		if (this.authService.getStoredOrganizationId()) {
			return this.settings?.cloudSettings?.recordTaskMessages ?? false
		}

		// User settings default to true if unspecified
		const userSettings = this.userSettings
		if (userSettings) {
			return userSettings.settings.taskSyncEnabled ?? true
		}

		return false
	}

	private async removeSettings(): Promise<void> {
		this.fetchGeneration++
		this.settings = undefined
		this.settingsOrganizationId = null
		this.userSettings = undefined

		// Clear cache keys
		await this.context.globalState.update(ORGANIZATION_SETTINGS_CACHE_KEY, undefined)
		await this.context.globalState.update(ORGANIZATION_SETTINGS_ORG_ID_CACHE_KEY, undefined)
		await this.context.globalState.update(USER_SETTINGS_CACHE_KEY, undefined)
	}

	public dispose(): void {
		this.fetchGeneration++
		if (this.authStateListener) {
			this.authService.off("auth-state-changed", this.authStateListener)
			this.authStateListener = undefined
		}
		this.removeAllListeners()
		this.timer.stop()
	}
}
