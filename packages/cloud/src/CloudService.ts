import type { Disposable, ExtensionContext } from "vscode"
import EventEmitter from "events"

import type {
	ErrorReport,
	LlmExchange,
	LlmExchangeOutcome,
	TelemetryEvent,
	ClineMessage,
	CloudServiceEvents,
	AuthService,
	SettingsService,
	CloudUserInfo,
	CloudLoginOptions,
	CloudOrganizationMembership,
	OrganizationAllowList,
	OrganizationSettings,
	ShareVisibility,
	UserSettingsConfig,
	UserSettingsData,
	UserFeatures,
} from "@tumble-code/types"

import { TaskNotFoundError } from "./errors.js"
import { WebAuthService } from "./WebAuthService.js"
import { StaticTokenAuthService } from "./StaticTokenAuthService.js"
import { CloudSettingsService } from "./CloudSettingsService.js"
import { StaticSettingsService } from "./StaticSettingsService.js"
import { CloudTelemetryClient as TelemetryClient } from "./TelemetryClient.js"
import { CloudShareService } from "./CloudShareService.js"
import { CloudAPI } from "./CloudAPI.js"
import { LlmExchangeClient } from "./LlmExchangeClient.js"
import { RetryQueue } from "./retry-queue/index.js"
import { resolveCloudEnvironment } from "./cloudEnvironment.js"

type AuthStateChangedPayload = CloudServiceEvents["auth-state-changed"][0]
type AuthUserInfoPayload = CloudServiceEvents["user-info"][0]
type SettingsPayload = CloudServiceEvents["settings-updated"][0]

export class CloudService extends EventEmitter<CloudServiceEvents> implements Disposable {
	private static _instance: CloudService | null = null
	private static _initializing: Promise<CloudService> | null = null

	private context: ExtensionContext

	private authStateListener: (data: AuthStateChangedPayload) => void
	private authUserInfoListener: (data: AuthUserInfoPayload) => void
	private settingsListener: (data: SettingsPayload) => void

	private isInitialized = false
	private log: (...args: unknown[]) => void

	/**
	 * Services
	 */

	private _authService: AuthService | null = null

	public get authService() {
		return this._authService
	}

	private _settingsService: SettingsService | null = null

	public get settingsService() {
		return this._settingsService
	}

	private _telemetryClient: TelemetryClient | null = null

	public get telemetryClient() {
		return this._telemetryClient
	}

	private _shareService: CloudShareService | null = null

	public get shareService() {
		return this._shareService
	}

	private _llmExchangeClient: LlmExchangeClient | null = null

	private _cloudAPI: CloudAPI | null = null

	public get cloudAPI() {
		return this._cloudAPI
	}

	private _retryQueue: RetryQueue | null = null

	private _isCloudAgent = false

	public get isCloudAgent() {
		return this._isCloudAgent
	}

	/**
	 * The stored secret values (provider keys, custom header values, code-index keys of every
	 * profile), read on each send: every payload for the cloud passes `redactSecrets` with them.
	 */
	public readonly secretValues: () => readonly string[]

	private constructor(
		context: ExtensionContext,
		secretValues: () => readonly string[],
		log?: (...args: unknown[]) => void,
	) {
		super()

		this.context = context
		this.secretValues = secretValues
		this.log = log || console.log

		this.authStateListener = (data: AuthStateChangedPayload) => {
			// Handle retry queue based on auth state changes
			this.handleAuthStateChangeForRetryQueue(data)
			this.emit("auth-state-changed", data)
		}

		this.authUserInfoListener = (data: AuthUserInfoPayload) => {
			this.emit("user-info", data)
		}

		this.settingsListener = (data: SettingsPayload) => {
			this.emit("settings-updated", data)
		}
	}

	public async initialize(): Promise<void> {
		if (this.isInitialized) {
			return
		}

		try {
			const { staticToken, staticOrgSettings } = resolveCloudEnvironment()

			if (staticToken) {
				this._authService = new StaticTokenAuthService(staticToken, this.log)
				this._isCloudAgent = true
			} else {
				this._authService = new WebAuthService(this.context, this.log)
			}

			this._authService.on("auth-state-changed", this.authStateListener)
			this._authService.on("user-info", this.authUserInfoListener)
			await this._authService.initialize()

			if (staticOrgSettings) {
				this._settingsService = new StaticSettingsService(staticOrgSettings, this.log)
			} else {
				const cloudSettingsService = new CloudSettingsService(this.context, this._authService, this.log)

				cloudSettingsService.on("settings-updated", this.settingsListener)
				await cloudSettingsService.initialize()

				this._settingsService = cloudSettingsService
			}

			this._cloudAPI = new CloudAPI(this._authService, this.context, this.log)

			// Initialize retry queue with auth header provider.
			this._retryQueue = new RetryQueue(
				this.context.workspaceState,
				undefined, // Use default config.
				this.log,
				() => {
					// Provide fresh auth headers for retries.
					const sessionToken = this._authService?.getSessionToken()

					if (sessionToken) {
						return { Authorization: `Bearer ${sessionToken}` }
					}

					return undefined
				},
			)

			this._telemetryClient = new TelemetryClient(
				this._authService,
				this._settingsService,
				this.secretValues,
				this._retryQueue,
			)

			this._shareService = new CloudShareService(this._cloudAPI, this._settingsService, this.log)

			this._llmExchangeClient = new LlmExchangeClient(this._authService, this.secretValues, this.log)

			this.isInitialized = true
		} catch (error) {
			this.log("[CloudService] Failed to initialize:", error)
			throw new Error(`Failed to initialize CloudService: ${error}`)
		}
	}

	// AuthService

	public async login(options?: CloudLoginOptions): Promise<void> {
		this.ensureInitialized()
		return this.authService!.login(options)
	}

	public async logout(): Promise<void> {
		this.ensureInitialized()
		return this.authService!.logout()
	}

	public isAuthenticated(): boolean {
		this.ensureInitialized()
		return this.authService!.isAuthenticated()
	}

	public hasActiveSession(): boolean {
		this.ensureInitialized()
		return this.authService!.hasActiveSession()
	}

	public getUserInfo(): CloudUserInfo | null {
		this.ensureInitialized()
		return this.authService!.getUserInfo()
	}

	public getOrganizationId(): string | null {
		this.ensureInitialized()
		const userInfo = this.authService!.getUserInfo()
		return userInfo?.organizationId || null
	}

	public getAuthState(): string {
		this.ensureInitialized()
		return this.authService!.getState()
	}

	public async handleAuthCallback(
		code: string | null,
		state: string | null,
		organizationId?: string | null,
	): Promise<void> {
		this.ensureInitialized()
		return this.authService!.handleCallback(code, state, organizationId)
	}

	public async switchOrganization(organizationId: string | null): Promise<void> {
		this.ensureInitialized()

		// Perform the organization switch
		// StaticTokenAuthService will throw an error if organization switching is not supported
		await this.authService!.switchOrganization(organizationId)
	}

	public async getOrganizationMemberships(): Promise<CloudOrganizationMembership[]> {
		this.ensureInitialized()

		// StaticTokenAuthService will throw an error if organization memberships are not supported
		return await this.authService!.getOrganizationMemberships()
	}

	// SettingsService

	public getAllowList(): OrganizationAllowList {
		this.ensureInitialized()
		return this.settingsService!.getAllowList()
	}

	public getOrganizationSettings(): OrganizationSettings | undefined {
		this.ensureInitialized()
		return this.settingsService!.getSettings()
	}

	public getUserSettings(): UserSettingsData | undefined {
		this.ensureInitialized()
		return this.settingsService!.getUserSettings()
	}

	public getUserFeatures(): UserFeatures {
		this.ensureInitialized()
		return this.settingsService!.getUserFeatures()
	}

	public getUserSettingsConfig(): UserSettingsConfig {
		this.ensureInitialized()
		return this.settingsService!.getUserSettingsConfig()
	}

	public async updateUserSettings(settings: Partial<UserSettingsConfig>): Promise<boolean> {
		this.ensureInitialized()
		return this.settingsService!.updateUserSettings(settings)
	}

	public isTaskSyncEnabled(): boolean {
		this.ensureInitialized()
		return this.settingsService!.isTaskSyncEnabled()
	}

	// TelemetryClient

	public captureEvent(event: TelemetryEvent): void {
		this.ensureInitialized()
		this.telemetryClient!.capture(event)
	}

	/**
	 * Whether error reports may be sent: signed in to the cloud and telemetry
	 * not switched off by the environment. Never throws, so a caller can use it
	 * as a cheap gate before building anything.
	 */
	public isErrorReportingEnabled(): boolean {
		if (!this.isInitialized || !this._telemetryClient) {
			return false
		}

		return this.isAuthenticated() && this._telemetryClient.isTelemetryEnabled()
	}

	public async sendErrorReport(report: ErrorReport): Promise<void> {
		this.ensureInitialized()
		await this.telemetryClient!.sendErrorReport(report)
	}

	// LLM exchange recording (the training dataset)

	/**
	 * Whether LLM exchanges are recorded: the error-report gate (signed in,
	 * telemetry not switched off by the environment) plus the user's switch in
	 * the cloud. `undefined` while the switch was not read yet for this session.
	 * Never throws and never fetches.
	 */
	public getExchangeRecordingState(): boolean | undefined {
		if (!this.isErrorReportingEnabled() || !this._llmExchangeClient) {
			return false
		}

		return this._llmExchangeClient.getRecordingState()
	}

	/** The recording switch, read from the cloud when it is not known yet. */
	public async resolveExchangeRecording(): Promise<boolean> {
		if (!this.isErrorReportingEnabled() || !this._llmExchangeClient) {
			return false
		}

		return this._llmExchangeClient.resolveRecordingEnabled()
	}

	public async sendLlmExchange(exchange: LlmExchange): Promise<boolean> {
		this.ensureInitialized()
		return this._llmExchangeClient!.sendExchange(exchange)
	}

	public async sendLlmExchangeOutcome(outcome: LlmExchangeOutcome): Promise<boolean> {
		this.ensureInitialized()
		return this._llmExchangeClient!.sendOutcome(outcome)
	}

	// ShareService

	public async shareTask(
		taskId: string,
		visibility: ShareVisibility = "organization",
		clineMessages?: ClineMessage[],
		workspacePath?: string,
	) {
		this.ensureInitialized()

		const backfill = () =>
			workspacePath !== undefined
				? this.telemetryClient!.backfillMessages(clineMessages!, taskId, workspacePath)
				: this.telemetryClient!.backfillMessages(clineMessages!, taskId)

		// The extension is the source of truth for its own task. The server copy may
		// be absent (the task ran while the backend was unreachable) or partial (the
		// live bridge connected mid-task and only captured the later messages, while
		// the opening turns were never uploaded). Upload the full local history before
		// sharing so the shared view shows the whole conversation and a real title —
		// not just the api_req_started fragments that yield "Untitled task" + metrics.
		// backfillMessages replaces the task's stored rows, so this is safe to run on
		// every share.
		if (clineMessages?.length) {
			await backfill()
		}

		try {
			return await this.shareService!.shareTask(taskId, visibility)
		} catch (error) {
			if (error instanceof TaskNotFoundError && clineMessages?.length) {
				// The up-front backfill is best-effort (it swallows network errors), so
				// a TaskNotFoundError here means it silently no-op'd — retry once.
				await backfill()
				return await this.shareService!.shareTask(taskId, visibility)
			}

			throw error
		}
	}

	public async canShareTask(): Promise<boolean> {
		this.ensureInitialized()
		return this.shareService!.canShareTask()
	}

	public async canSharePublicly(): Promise<boolean> {
		this.ensureInitialized()
		return this.shareService!.canSharePublicly()
	}

	// Lifecycle

	public dispose(): void {
		if (this.authService) {
			this.authService.off("auth-state-changed", this.authStateListener)
			this.authService.off("user-info", this.authUserInfoListener)
			if (this.authService instanceof WebAuthService || this.authService instanceof StaticTokenAuthService) {
				this.authService.dispose()
			}
		}

		if (this.settingsService) {
			if (this.settingsService instanceof CloudSettingsService) {
				this.settingsService.off("settings-updated", this.settingsListener)
			}

			this.settingsService.dispose()
		}

		if (this._retryQueue) {
			this._retryQueue.dispose()
		}

		this.isInitialized = false
	}

	private ensureInitialized(): void {
		if (!this.isInitialized) {
			throw new Error("CloudService not initialized.")
		}
	}

	static get instance(): CloudService {
		if (!this._instance) {
			throw new Error("CloudService not initialized")
		}

		return this._instance
	}

	static async createInstance(
		context: ExtensionContext,
		secretValues: () => readonly string[],
		log?: (...args: unknown[]) => void,
		eventHandlers?: Partial<{
			[K in keyof CloudServiceEvents]: (...args: CloudServiceEvents[K]) => void
		}>,
	): Promise<CloudService> {
		if (this._instance) {
			throw new Error("CloudService instance already created")
		}

		// A concurrent call awaits the start already in flight instead of
		// building a second instance (and its services) that would be dropped.
		if (this._initializing) {
			return this._initializing
		}

		this._initializing = this.startInstance(context, secretValues, log, eventHandlers)
		try {
			return await this._initializing
		} finally {
			this._initializing = null
		}
	}

	private static async startInstance(
		context: ExtensionContext,
		secretValues: () => readonly string[],
		log?: (...args: unknown[]) => void,
		eventHandlers?: Partial<{
			[K in keyof CloudServiceEvents]: (...args: CloudServiceEvents[K]) => void
		}>,
	): Promise<CloudService> {
		const instance = new CloudService(context, secretValues, log)

		// Assigned only once the service works: a failed start must not leave a
		// half-built singleton that blocks every later attempt.
		await instance.initialize()
		this._instance = instance

		if (eventHandlers) {
			for (const [event, handler] of Object.entries(eventHandlers)) {
				if (handler) {
					instance.on(
						event as keyof CloudServiceEvents,
						handler as (...args: CloudServiceEvents[keyof CloudServiceEvents]) => void,
					)
				}
			}
		}

		await instance.authService?.broadcast()

		return instance
	}

	static hasInstance(): boolean {
		return this._instance !== null && this._instance.isInitialized
	}

	static resetInstance(): void {
		if (this._instance) {
			this._instance.dispose()
			this._instance = null
		}
	}

	/**
	 * Signed in and ready. False (not a throw) while createInstance is still
	 * initializing: extension activation starts the cloud in the background,
	 * so a task can ask before the start has finished.
	 */
	static isEnabled(): boolean {
		return this.hasInstance() && this._instance!.isAuthenticated()
	}

	/**
	 * Handle auth state changes for the retry queue
	 * - Pause queue when not in 'active-session' state
	 * - Clear queue when user logs out or logs in as different user
	 * - Resume queue when returning to active-session with same user
	 */
	private handleAuthStateChangeForRetryQueue(data: AuthStateChangedPayload): void {
		if (!this._retryQueue) {
			return
		}

		const newState = data.state
		const userInfo = this.getUserInfo()
		const newUserId = userInfo?.id

		this.log(`[CloudService] Auth state changed to: ${newState}, user: ${newUserId}`)

		// Handle different auth states
		switch (newState) {
			case "active-session":
				// Drops the queue first when a different user signed in, then
				// resumes either way.
				this._retryQueue.clearIfUserChanged(newUserId)
				this._retryQueue.resume()
				this.log("[CloudService] Resuming retry queue for active session")
				break

			case "logged-out":
				// User is logged out, clear the queue. Unconditionally: when the
				// user info never arrived, the queue does not know a user was
				// signed in, and clearIfUserChanged(undefined) alone kept it.
				this._retryQueue.clear()
				this._retryQueue.clearIfUserChanged(undefined)
				this._retryQueue.pause()
				this.log("[CloudService] Pausing and clearing retry queue for logged-out state")
				break

			case "initializing":
			case "attempting-session":
				// Transitional states, pause the queue but don't clear
				this._retryQueue.pause()
				this.log(`[CloudService] Pausing retry queue during ${newState}`)
				break

			case "inactive-session":
				// Session is inactive (possibly expired), pause but don't clear
				// The queue might resume if the session becomes active again
				this._retryQueue.pause()
				this.log("[CloudService] Pausing retry queue for inactive session")
				break

			default:
				// Unknown state, pause as a safety measure
				this._retryQueue.pause()
				this.log(`[CloudService] Pausing retry queue for unknown state: ${newState}`)
		}
	}
}
