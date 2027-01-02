import type EventEmitter from "events"

import { z } from "zod"

import { TumbleCodeEventName } from "./events.js"
import { globalSettingsSchema, autoApprovalModes } from "./global-settings.js"
import { opaqueProviderProfileSchema, type PersistedProviderProfile } from "./provider-profile.js"
import { mcpMarketplaceItemSchema } from "./marketplace.js"

/**
 * JWTPayload
 */

export interface JWTPayload {
	iss?: string // Issuer (should be 'rcc')
	sub?: string // Subject - CloudJob ID for job tokens (t:'cj'), User ID for auth tokens (t:'auth')
	exp?: number // Expiration time
	iat?: number // Issued at time
	nbf?: number // Not before time
	v?: number // Version (should be 1)
	r?: {
		u?: string // User ID (always present in valid tokens)
		o?: string // Organization ID (optional - undefined when orgId is null)
		t?: string // Token type: 'cj' for job tokens, 'auth' for auth tokens
	}
}

/**
 * CloudUserInfo
 */

export interface CloudUserInfo {
	id?: string
	name?: string
	email?: string
	picture?: string
	organizationId?: string
	organizationName?: string
	organizationRole?: string
	organizationImageUrl?: string
}

/**
 * CloudOrganization
 */

export interface CloudOrganization {
	id: string
	name: string
	slug?: string
	image_url?: string
	has_image?: boolean
	created_at?: number
	updated_at?: number
}

/**
 * CloudOrganizationMembership
 */

export interface CloudOrganizationMembership {
	id: string
	organization: CloudOrganization
	role: string
	permissions?: string[]
	created_at?: number
	updated_at?: number
}

/**
 * OrganizationAllowList
 */

export const organizationAllowListSchema = z.object({
	allowAll: z.boolean(),
	providers: z.record(
		z.string(),
		z.object({
			allowAll: z.boolean(),
			models: z.array(z.string()).optional(),
		}),
	),
})

export type OrganizationAllowList = z.infer<typeof organizationAllowListSchema>

/**
 * OrganizationDefaultSettings
 */

export const organizationDefaultSettingsSchema = globalSettingsSchema
	.pick({
		enableCheckpoints: true,
		maxOpenTabsContext: true,
		maxWorkspaceFiles: true,
		showRooIgnoredFiles: true,
		terminalCommandDelay: true,
		terminalShellIntegrationDisabled: true,
		terminalShellIntegrationTimeout: true,
		terminalZshClearEolMark: true,
		disabledTools: true,
	})
	// Add stronger validations for some fields.
	.merge(
		z.object({
			maxOpenTabsContext: z.number().int().nonnegative().optional(),
			maxWorkspaceFiles: z.number().int().nonnegative().optional(),
			terminalCommandDelay: z.number().int().nonnegative().optional(),
			terminalShellIntegrationTimeout: z.number().int().nonnegative().optional(),
		}),
	)

/**
 * WorkspaceTaskVisibility
 */

const workspaceTaskVisibilitySchema = z.enum(["all", "list-only", "admins-and-creator", "creator", "full-lockdown"])

/**
 * OrganizationCloudSettings
 */

export const organizationCloudSettingsSchema = z.object({
	recordTaskMessages: z.boolean().optional(),
	enableTaskSharing: z.boolean().optional(),
	allowPublicTaskSharing: z.boolean().optional(),
	taskShareExpirationDays: z.number().int().positive().optional(),
	allowMembersViewAllTasks: z.boolean().optional(),
	workspaceTaskVisibility: workspaceTaskVisibilitySchema.optional(),
	llmEnhancedFeaturesEnabled: z.boolean().optional(),
})

/**
 * OrganizationFeatures
 */

export const organizationFeaturesSchema = z.object({})

/**
 * OrganizationSettings
 */

export const organizationSettingsSchema = z.object({
	version: z.number(),
	cloudSettings: organizationCloudSettingsSchema.optional(),
	defaultSettings: organizationDefaultSettingsSchema,
	allowList: organizationAllowListSchema,
	features: organizationFeaturesSchema.optional(),
	hiddenMcps: z.array(z.string()).optional(),
	hideMarketplaceMcps: z.boolean().optional(),
	mcps: z.array(mcpMarketplaceItemSchema).optional(),
	providerProfiles: z.record(z.string(), opaqueProviderProfileSchema).optional(),
})

type InferredOrganizationSettings = z.infer<typeof organizationSettingsSchema>

export type OrganizationSettings = Omit<InferredOrganizationSettings, "providerProfiles"> & {
	providerProfiles?: Record<string, PersistedProviderProfile>
}

/**
 * User Settings Schemas
 */

export const userFeaturesSchema = z.object({})

export type UserFeatures = z.infer<typeof userFeaturesSchema>

export const userSettingsConfigSchema = z.object({
	taskSyncEnabled: z.boolean().optional(),
	llmEnhancedFeaturesEnabled: z.boolean().optional(),
})

export type UserSettingsConfig = z.infer<typeof userSettingsConfigSchema>

export const userSettingsDataSchema = z.object({
	features: userFeaturesSchema,
	settings: userSettingsConfigSchema,
	version: z.number(),
})

export type UserSettingsData = z.infer<typeof userSettingsDataSchema>

/**
 * Constants
 */

export const ORGANIZATION_ALLOW_ALL: OrganizationAllowList = {
	allowAll: true,
	providers: {},
} as const

/**
 * ShareVisibility
 */

export type ShareVisibility = "organization" | "public"

/**
 * ShareResponse
 */

export const shareResponseSchema = z.object({
	success: z.boolean(),
	shareUrl: z.string().optional(),
	error: z.string().optional(),
	isNewShare: z.boolean().optional(),
	manageUrl: z.string().optional(),
})

export type ShareResponse = z.infer<typeof shareResponseSchema>

export const unshareResponseSchema = z.object({
	success: z.boolean(),
	revoked: z.boolean(),
})

export type UnshareResponse = z.infer<typeof unshareResponseSchema>

/**
 * Cloud Sessions API Schemas (/api/tasks)
 *
 * All optional fields use `.optional()` (NOT `.nullable()`), matching the
 * backend's `response_model_exclude_none=True` contract.
 */

export const cloudTaskShareStatusSchema = z.object({
	shareUrl: z.string().optional(),
	visibility: z.string(),
	expiresAt: z.string().optional(),
	expired: z.boolean(),
})

export const cloudTaskQualitySchema = z.object({
	grade: z.string(),
	gradeLabel: z.string(),
	requests: z.number(),
	errors: z.number(),
	retries: z.number(),
	interventions: z.number(),
	completionReplies: z.number(),
	condense: z.number(),
	tools: z.number(),
	toolPaths: z.number(),
	distinctToolPaths: z.number(),
	repeatedWork: z.number(),
	completed: z.boolean(),
})

export const cloudTaskSummarySchema = z.object({
	id: z.string(),
	title: z.string(),
	promptExcerpt: z.string().optional(),
	projectId: z.string().optional(),
	projectName: z.string().optional(),
	workspacePath: z.string().optional(),
	clientKind: z.string(),
	models: z.string().optional(),
	primaryModel: z.string().optional(),
	parentTaskId: z.string().optional(),
	messageCount: z.number(),
	tokensIn: z.number(),
	tokensOut: z.number(),
	cacheReads: z.number(),
	cacheWrites: z.number(),
	cost: z.number(),
	durationMs: z.number(),
	runCost: z.number(),
	runTokens: z.number(),
	runDurationMs: z.number(),
	grade: z.string(),
	gradeLabel: z.string(),
	completed: z.boolean(),
	isShared: z.boolean(),
	shareUrl: z.string().optional(),
	shareVisibility: z.string().optional(),
	createdAt: z.string(),
	updatedAt: z.string(),
	firstTs: z.number().optional(),
	lastTs: z.number().optional(),
})

export type CloudTaskSummary = z.infer<typeof cloudTaskSummarySchema>

export const cloudTaskListResponseSchema = z.object({
	tasks: z.array(cloudTaskSummarySchema),
	total: z.number(),
	limit: z.number(),
	offset: z.number(),
	hasMore: z.boolean(),
})

export type CloudTaskListResponse = z.infer<typeof cloudTaskListResponseSchema>

export const cloudTaskDetailSchema = cloudTaskSummarySchema.extend({
	quality: cloudTaskQualitySchema,
	share: cloudTaskShareStatusSchema.optional(),
	subtaskCount: z.number(),
	isLive: z.boolean(),
})

export type CloudTaskDetail = z.infer<typeof cloudTaskDetailSchema>

export interface CloudTaskSubtask {
	id: string
	parentTaskId?: string
	title: string
	messageCount: number
	cost: number
	tokensIn: number
	tokensOut: number
	durationMs: number
	runCost: number
	runTokens: number
	runDurationMs: number
	grade: string
	gradeLabel: string
	completed: boolean
	createdAt: string
	updatedAt: string
	children: CloudTaskSubtask[]
}

export const cloudTaskSubtaskSchema: z.ZodType<CloudTaskSubtask> = z.lazy(() =>
	z.object({
		id: z.string(),
		parentTaskId: z.string().optional(),
		title: z.string(),
		messageCount: z.number(),
		cost: z.number(),
		tokensIn: z.number(),
		tokensOut: z.number(),
		durationMs: z.number(),
		runCost: z.number(),
		runTokens: z.number(),
		runDurationMs: z.number(),
		grade: z.string(),
		gradeLabel: z.string(),
		completed: z.boolean(),
		createdAt: z.string(),
		updatedAt: z.string(),
		children: z.array(cloudTaskSubtaskSchema),
	}),
)

export const cloudTaskSubtasksResponseSchema = z.object({
	taskId: z.string(),
	total: z.number(),
	subtasks: z.array(cloudTaskSubtaskSchema),
})

export type CloudTaskSubtasksResponse = z.infer<typeof cloudTaskSubtasksResponseSchema>

export const cloudTaskMessageItemSchema = z.object({
	id: z.string(),
	messageTs: z.number().optional(),
	isPartial: z.boolean(),
	qKind: z.string().optional(),
	toolPath: z.string().optional(),
	tokensIn: z.number(),
	tokensOut: z.number(),
	cost: z.number(),
	durationMs: z.number(),
	data: z.unknown(),
})

export const cloudTaskMessagesResponseSchema = z.object({
	taskId: z.string(),
	total: z.number(),
	limit: z.number(),
	offset: z.number(),
	order: z.enum(["asc", "desc"]),
	hasMore: z.boolean(),
	messages: z.array(cloudTaskMessageItemSchema),
})

export type CloudTaskMessagesResponse = z.infer<typeof cloudTaskMessagesResponseSchema>

export const cloudTaskDeleteResponseSchema = z.object({
	success: z.boolean(),
	deleted: z.number(),
})

export type CloudTaskDeleteResponse = z.infer<typeof cloudTaskDeleteResponseSchema>

export interface CloudTaskListParams {
	q?: string
	projectId?: string
	model?: string
	completed?: boolean
	clientKind?: "vscode" | "cli"
	sort?: "updated" | "created" | "cost" | "tokens" | "messages" | "duration"
	dir?: "asc" | "desc"
	includeSubtasks?: boolean
	limit?: number
	offset?: number
}

export interface CloudTaskMessagesParams {
	order?: "asc" | "desc"
	limit?: number
	offset?: number
}

export const cloudTaskHandoffMessageSchema = z.object({
	role: z.enum(["user", "assistant"]),
	text: z.string(),
	ts: z.number().optional(),
})

export const cloudTaskHandoffSchema = z.object({
	taskId: z.string(),
	title: z.string(),
	status: z.enum(["open", "done"]),
	createdAt: z.string(),
	updatedAt: z.string(),
	gitBranch: z.string().optional(),
	gitCommit: z.string().optional(),
	workspacePath: z.string().optional(),
	tags: z.array(z.string()).optional(),
	note: z.string().optional(),
	handoffMarkdown: z.string(),
	truncated: z.boolean(),
	messages: z.array(cloudTaskHandoffMessageSchema).optional(),
})

export type CloudTaskHandoff = z.infer<typeof cloudTaskHandoffSchema>

export interface CloudTaskHandoffParams {
	includeMessages?: boolean
	messageLimit?: number
}

/**
 * Cloud sign-in options and the loopback redirect (RFC 8252)
 */

/** Options for `AuthService.login` and `CloudService.login`. */
export interface CloudLoginOptions {
	/**
	 * Where the cloud sends the browser after sign-in, instead of the editor's
	 * `vscode://` deep link. Only a loopback address is accepted (see
	 * `isLoopbackAuthRedirect`): the CLI listens there for
	 * `<authRedirect>/auth/clerk/callback?code=...&state=...`.
	 */
	authRedirect?: string
}

const LOOPBACK_AUTH_REDIRECT = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{3,4})$/

/**
 * True for `http://127.0.0.1:<port>`, `http://localhost:<port>` or
 * `http://[::1]:<port>` with a port from 1024 to 65535 and nothing after the
 * port (no path, query, fragment or trailing slash). The cloud API applies the
 * same rule before it redirects a browser there.
 */
export function isLoopbackAuthRedirect(value: string): boolean {
	const match = LOOPBACK_AUTH_REDIRECT.exec(value)

	if (!match) {
		return false
	}

	const port = Number(match[2])
	return port >= 1024 && port <= 65535
}

/**
 * AuthService
 */

export type AuthState = "initializing" | "logged-out" | "active-session" | "attempting-session" | "inactive-session"

export interface AuthService extends EventEmitter<AuthServiceEvents> {
	// Lifecycle
	initialize(): Promise<void>
	broadcast(): void

	// Authentication methods
	login(options?: CloudLoginOptions): Promise<void>
	logout(): Promise<void>
	handleCallback(code: string | null, state: string | null, organizationId?: string | null): Promise<void>
	switchOrganization(organizationId: string | null): Promise<void>

	// State methods
	getState(): AuthState
	isAuthenticated(): boolean
	hasActiveSession(): boolean

	// Token and user info
	getSessionToken(): string | undefined
	getUserInfo(): CloudUserInfo | null
	getStoredOrganizationId(): string | null

	// Organization management
	getOrganizationMemberships(): Promise<CloudOrganizationMembership[]>
}

/**
 * AuthServiceEvents
 */

export interface AuthServiceEvents {
	"auth-state-changed": [
		data: {
			state: AuthState
			previousState: AuthState
		},
	]
	"user-info": [data: { userInfo: CloudUserInfo }]
}

/**
 * SettingsService
 */

/**
 * Interface for settings services that provide organization settings
 */
export interface SettingsService {
	/**
	 * Get the organization allow list
	 * @returns The organization allow list or default if none available
	 */
	getAllowList(): OrganizationAllowList

	/**
	 * Get the current organization settings
	 * @returns The organization settings or undefined if none available
	 */
	getSettings(): OrganizationSettings | undefined

	/**
	 * Get the current user settings
	 * @returns The user settings data or undefined if none available
	 */
	getUserSettings(): UserSettingsData | undefined

	/**
	 * Get the current user features
	 * @returns The user features or empty object if none available
	 */
	getUserFeatures(): UserFeatures

	/**
	 * Get the current user settings configuration
	 * @returns The user settings configuration or empty object if none available
	 */
	getUserSettingsConfig(): UserSettingsConfig

	/**
	 * Update user settings with partial configuration
	 * @param settings Partial user settings configuration to update
	 * @returns Promise that resolves to true if successful, false otherwise
	 */
	updateUserSettings(settings: Partial<UserSettingsConfig>): Promise<boolean>

	/**
	 * Determines if task sync/recording is enabled based on organization and user settings
	 * Organization settings take precedence over user settings.
	 * User settings default to true if unspecified.
	 * @returns true if task sync is enabled, false otherwise
	 */
	isTaskSyncEnabled(): boolean

	/**
	 * Dispose of the settings service and clean up resources
	 */
	dispose(): void
}

/**
 * SettingsServiceEvents
 */

export interface SettingsServiceEvents {
	"settings-updated": [data: Record<string, never>]
}

/**
 * CloudServiceEvents
 */

export type CloudServiceEvents = AuthServiceEvents & SettingsServiceEvents

/**
 * Constants
 */

export const HEARTBEAT_INTERVAL_MS = 20_000

/**
 * AutoApprovalSettings
 *
 * The subset of auto-approval state the web cockpit can both display and steer:
 * the master kill-switch, the main mode selector (default / bypass / autonomous),
 * and the detailed per-tool toggles. Mirrors the same keys in GlobalSettings.
 */

export const autoApprovalSettingsSchema = z.object({
	autoApprovalEnabled: z.boolean().optional(),
	autoApprovalMode: z.enum(autoApprovalModes).optional(),
	alwaysAllowReadOnly: z.boolean().optional(),
	alwaysAllowWrite: z.boolean().optional(),
	alwaysAllowExecute: z.boolean().optional(),
	alwaysAllowMcp: z.boolean().optional(),
	alwaysAllowModeSwitch: z.boolean().optional(),
	alwaysAllowSubtasks: z.boolean().optional(),
	alwaysApprovePlan: z.boolean().optional(),
})

export type AutoApprovalSettings = z.infer<typeof autoApprovalSettingsSchema>

/**
 * TaskBridgeEvent
 */

export enum TaskBridgeEventName {
	Message = TumbleCodeEventName.Message,
	TaskModeSwitched = TumbleCodeEventName.TaskModeSwitched,
	TaskInteractive = TumbleCodeEventName.TaskInteractive,
	InstanceState = "instanceState",
	SubtaskTree = "subtask_tree",
}

/**
 * Remote-control start_task validation limits (shared across web, bridge, and host).
 */

const BRIDGE_MODE_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/
const BRIDGE_PROFILE_NAME_MAX_LENGTH = 128
// eslint-disable-next-line no-control-regex
const BRIDGE_CONTROL_CHARS_REGEX = /[\x00-\x1f\x7f]/
const BRIDGE_START_IMAGES_MAX = 4
const BRIDGE_START_IMAGE_MAX_BASE64_BYTES = 2 * 1024 * 1024
const BRIDGE_START_IMAGES_TOTAL_MAX_BASE64_BYTES = 6 * 1024 * 1024
const BRIDGE_IMAGE_DATA_URL_REGEX = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/

const bridgeTargetClientSchema = z.enum(["vscode", "cli"])

const bridgeStartImageSchema = z
	.string()
	.min(1)
	.refine((value) => {
		const match = BRIDGE_IMAGE_DATA_URL_REGEX.exec(value)
		if (!match) return false
		const b64 = match[2]
		if (!b64) return false
		return b64.length > 0 && b64.length % 4 === 0 && b64.length <= BRIDGE_START_IMAGE_MAX_BASE64_BYTES
	}, "Invalid or oversized image attachment (allowed: png, jpeg, webp, gif; max 2 MB base64)")

const bridgeStartImagesSchema = z
	.array(bridgeStartImageSchema)
	.max(BRIDGE_START_IMAGES_MAX)
	.refine((images) => {
		let total = 0
		for (const img of images) {
			const comma = img.indexOf(",")
			if (comma === -1) return false
			total += img.length - comma - 1
			if (total > BRIDGE_START_IMAGES_TOTAL_MAX_BASE64_BYTES) return false
		}
		return true
	}, "Total image attachments exceed 6 MB base64 limit")

export const bridgeStartTaskPayloadSchema = z.object({
	text: z.string(),
	mode: z.string().regex(BRIDGE_MODE_SLUG_REGEX).optional(),
	profileName: z
		.string()
		.min(1)
		.max(BRIDGE_PROFILE_NAME_MAX_LENGTH)
		.refine((v) => v.trim().length > 0 && !BRIDGE_CONTROL_CHARS_REGEX.test(v), {
			message: "profileName must be non-blank and contain no control characters",
		})
		.optional(),
	images: bridgeStartImagesSchema.optional(),
	targetClient: bridgeTargetClientSchema.optional(),
})

interface TaskBridgeSubtaskNode {
	id: string
	title: string
	hoverTitle?: string
	messageCount: number
	tokens?: string
	tokensIn?: number
	tokensOut?: number
	cost?: string
	costValue?: number
	duration?: string
	durationTitle?: string
	tokensTitle?: string
	costTitle?: string
	rollup?: boolean
	grade: string
	gradeLabel: string
	gradeTitle?: string
	liveState?: string
	liveLabel?: string
	children: TaskBridgeSubtaskNode[]
}

const taskBridgeSubtaskNodeSchema: z.ZodType<TaskBridgeSubtaskNode> = z.lazy(() =>
	z.object({
		id: z.string(),
		title: z.string(),
		hoverTitle: z.string().optional(),
		messageCount: z.number(),
		tokens: z.string().optional(),
		tokensIn: z.number().optional(),
		tokensOut: z.number().optional(),
		cost: z.string().optional(),
		costValue: z.number().optional(),
		duration: z.string().optional(),
		durationTitle: z.string().optional(),
		tokensTitle: z.string().optional(),
		costTitle: z.string().optional(),
		rollup: z.boolean().optional(),
		grade: z.string(),
		gradeLabel: z.string(),
		gradeTitle: z.string().optional(),
		liveState: z.string().optional(),
		liveLabel: z.string().optional(),
		children: z.array(taskBridgeSubtaskNodeSchema),
	}),
)

export const taskBridgeSubtaskTreeEventSchema = z.object({
	type: z.literal(TaskBridgeEventName.SubtaskTree),
	taskId: z.string(),
	subtaskCount: z.number().int().nonnegative(),
	subtasks: z.array(taskBridgeSubtaskNodeSchema),
	totals: z
		.object({
			tokensIn: z.number(),
			tokensOut: z.number(),
			cost: z.number(),
		})
		.optional(),
})

/**
 * TaskBridgeCommand
 */

export enum TaskBridgeCommandName {
	Message = "message",
	ApproveAsk = "approve_ask",
	DenyAsk = "deny_ask",
	StopTask = "stop_task",
	SetAutoApproval = "set_auto_approval",
	ResumeTask = "resume_task",
	/** Starts a new task with the id the server chose (a session started on the web page). */
	StartTask = "start_task",
}

export const taskBridgeCommandSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal(TaskBridgeCommandName.Message),
		taskId: z.string(),
		payload: z.object({
			text: z.string(),
			images: z.array(z.string()).optional(),
			mode: z.string().optional(),
			providerProfile: z.string().optional(),
		}),
		timestamp: z.number(),
	}),
	z.object({
		type: z.literal(TaskBridgeCommandName.ApproveAsk),
		taskId: z.string(),
		payload: z.object({
			text: z.string().optional(),
			images: z.array(z.string()).optional(),
		}),
		timestamp: z.number(),
	}),
	z.object({
		type: z.literal(TaskBridgeCommandName.DenyAsk),
		taskId: z.string(),
		payload: z.object({
			text: z.string().optional(),
			images: z.array(z.string()).optional(),
		}),
		timestamp: z.number(),
	}),
	z.object({
		type: z.literal(TaskBridgeCommandName.StopTask),
		taskId: z.string(),
		timestamp: z.number(),
	}),
	z.object({
		type: z.literal(TaskBridgeCommandName.SetAutoApproval),
		taskId: z.string(),
		payload: autoApprovalSettingsSchema,
		timestamp: z.number(),
	}),
	z.object({
		type: z.literal(TaskBridgeCommandName.ResumeTask),
		taskId: z.string(),
		timestamp: z.number(),
	}),
	z.object({
		type: z.literal(TaskBridgeCommandName.StartTask),
		taskId: z.string(),
		payload: bridgeStartTaskPayloadSchema,
		timestamp: z.number(),
	}),
])

export type TaskBridgeCommand = z.infer<typeof taskBridgeCommandSchema>

/**
 * ExtensionSocketEvents
 */

export enum ExtensionSocketEvents {
	CONNECTED = "extension:connected",

	REGISTER = "extension:register",
	UNREGISTER = "extension:unregister",

	HEARTBEAT = "extension:heartbeat",

	EVENT = "extension:event", // event from extension instance
	RELAYED_EVENT = "extension:relayed_event", // relay from server

	COMMAND = "extension:command", // command from user
	RELAYED_COMMAND = "extension:relayed_command", // relay from server
}

/**
 * TaskSocketEvents
 */

export enum TaskSocketEvents {
	JOIN = "task:join",
	LEAVE = "task:leave",

	EVENT = "task:event", // event from extension task
	RELAYED_EVENT = "task:relayed_event", // relay from server

	COMMAND = "task:command", // command from user
	RELAYED_COMMAND = "task:relayed_command", // relay from server
}
