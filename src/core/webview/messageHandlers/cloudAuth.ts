// Cloud and OpenAI Codex sign-in, organizations, task sharing and sync.

import * as vscode from "vscode"
import { CloudService, getTumbleCodeApiUrl } from "@tumble-code/cloud"
import { isSafeTaskId } from "@tumble-code/core"
import { TelemetryService } from "@tumble-code/telemetry"
import { type UserSettingsConfig, TelemetryEventName } from "@tumble-code/types"
import { t } from "../../../i18n"
import type { DomainHandlerMap } from "./types"
import { logger } from "../../../utils/logging"
import { waitForCloudStart } from "../../../extension/cloudStartup"

const MAX_HANDOFF_PROMPT_CHARS = 200_000
const HANDOFF_TRUNCATION_SUFFIX = "\n\n[Handoff briefing truncated due to size limit.]"

function buildCloudHandoffPrompt(handoff: {
	taskId: string
	title: string
	handoffMarkdown: string
	messages?: Array<{ role: "user" | "assistant"; text: string }>
}): string {
	const parts = [
		`Continue this cloud session ("${handoff.title}", id: ${handoff.taskId}).`,
		"",
		handoff.handoffMarkdown,
	]
	if (handoff.messages && handoff.messages.length > 0) {
		parts.push("", "## Conversation excerpt", "")
		for (const msg of handoff.messages) {
			const label = msg.role === "user" ? "User" : "Assistant"
			parts.push(`**${label}:**\n${msg.text}`, "")
		}
	}
	const full = parts.join("\n").trimEnd()
	if (full.length <= MAX_HANDOFF_PROMPT_CHARS) {
		return full
	}
	return `${full.slice(0, MAX_HANDOFF_PROMPT_CHARS - HANDOFF_TRUNCATION_SUFFIX.length)}${HANDOFF_TRUNCATION_SUFFIX}`
}

function validateCloudUrl(rawUrl: string): string | null {
	try {
		const apiUrl = new URL(getTumbleCodeApiUrl())
		const parsed = new URL(rawUrl)
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null
		}
		if (parsed.origin !== apiUrl.origin) {
			return null
		}
		return parsed.toString()
	} catch {
		return null
	}
}

export const cloudAuthHandlers: DomainHandlerMap<"cloudAuth"> = {
	shareCurrentTask: async (ctx, message) => {
		const { provider } = ctx
		const shareTaskId = provider.getCurrentTask()?.taskId
		const clineMessages = provider.getCurrentTask()?.clineMessages

		if (!shareTaskId) {
			vscode.window.showErrorMessage(t("common:errors.share_no_active_task"))
			return
		}

		try {
			const visibility = message.visibility || "organization"
			const result = await CloudService.instance.shareTask(shareTaskId, visibility, clineMessages)

			if (result.success && result.shareUrl) {
				// Show success notification
				const messageKey =
					visibility === "public"
						? "common:info.public_share_link_copied"
						: "common:info.organization_share_link_copied"
				vscode.window.showInformationMessage(t(messageKey))

				// Send success feedback to webview for inline display
				await provider.postMessageToWebview({
					type: "shareTaskSuccess",
					visibility,
					text: result.shareUrl,
				})
			} else {
				// Handle error
				const errorMessage = result.error || "Failed to create share link"
				if (errorMessage.includes("Authentication")) {
					vscode.window.showErrorMessage(t("common:errors.share_auth_required"))
				} else if (errorMessage.includes("sharing is not enabled")) {
					vscode.window.showErrorMessage(t("common:errors.share_not_enabled"))
				} else if (errorMessage.includes("not found")) {
					vscode.window.showErrorMessage(t("common:errors.share_task_not_found"))
				} else {
					vscode.window.showErrorMessage(errorMessage)
				}
			}
		} catch (error) {
			logger.error(`[shareCurrentTask] Unexpected error: ${error}`)
			vscode.window.showErrorMessage(t("common:errors.share_task_failed"))
		}
	},

	taskSyncEnabled: async (ctx, message) => {
		const { provider } = ctx
		const enabled = message.bool ?? false
		const updatedSettings: Partial<UserSettingsConfig> = { taskSyncEnabled: enabled }

		try {
			const updated = await CloudService.instance.updateUserSettings(updatedSettings)
			if (!updated) {
				logger.warn(`Failed to update cloud settings for task sync (enabled=${enabled}); reverting UI state`)
				await provider.postStateToWebviewWithoutClineMessages()
				vscode.window.showErrorMessage("Failed to update task sync setting.")
			}
		} catch (error) {
			logger.error(`Failed to update cloud settings for task sync: ${error}`)
			await provider.postStateToWebviewWithoutClineMessages()
			vscode.window.showErrorMessage("Failed to update task sync setting.")
		}
	},

	rooCloudSignIn: async (ctx, message) => {
		const { provider } = ctx
		try {
			TelemetryService.instance.captureEvent(TelemetryEventName.AUTHENTICATION_INITIATED)
			// The cloud starts in the background; the CLI's /login can come first.
			await waitForCloudStart()
			// The CLI passes a loopback address it listens on; the editor's deep
			// link stays the default.
			await (message.authRedirect
				? CloudService.instance.login({ authRedirect: message.authRedirect })
				: CloudService.instance.login())
		} catch (error) {
			logger.error(`AuthService#login failed: ${error}`)
			vscode.window.showErrorMessage("Sign in failed.")
			await provider.postMessageToWebview({
				type: "cloudAuthResult",
				text: "rooCloudSignIn",
				success: false,
				error: error instanceof Error ? error.message : String(error),
			})
		}
	},

	rooCloudSignOut: async (ctx) => {
		const { provider } = ctx
		try {
			await waitForCloudStart()
			await CloudService.instance.logout()
			await provider.postStateToWebviewWithoutClineMessages()
			await provider.postMessageToWebview({ type: "cloudAuthResult", text: "rooCloudSignOut", success: true })
		} catch (error) {
			logger.error(`AuthService#logout failed: ${error}`)
			vscode.window.showErrorMessage("Sign out failed.")
			await provider.postMessageToWebview({
				type: "cloudAuthResult",
				text: "rooCloudSignOut",
				success: false,
				error: error instanceof Error ? error.message : String(error),
			})
		}
	},

	openAiCodexSignIn: async (ctx) => {
		const { provider } = ctx
		try {
			const { openAiCodexOAuthManager } = await import("../../../integrations/openai-codex/oauth")
			const authUrl = await openAiCodexOAuthManager.startAuthorizationFlow()

			await vscode.env.openExternal(vscode.Uri.parse(authUrl))

			// Not awaited: the browser returns whenever the user finishes.
			openAiCodexOAuthManager
				.waitForCallback()
				.then(async () => {
					vscode.window.showInformationMessage(t("common:info.chatGptPlanSignedIn"))
					await provider.postStateToWebviewWithoutClineMessages()
				})
				.catch((error) => {
					logger.error(`OpenAI Codex OAuth callback failed: ${error}`)
					if (!String(error).includes("timed out")) {
						vscode.window.showErrorMessage(`OpenAI Codex sign in failed: ${error.message || error}`)
					}
				})
		} catch (error) {
			logger.error(`OpenAI Codex OAuth failed: ${error}`)
			vscode.window.showErrorMessage("OpenAI Codex sign in failed.")
		}
	},

	openAiCodexSignOut: async (ctx) => {
		const { provider } = ctx
		try {
			const { openAiCodexOAuthManager } = await import("../../../integrations/openai-codex/oauth")
			const { revoked } = await openAiCodexOAuthManager.signOut()
			if (revoked) {
				vscode.window.showInformationMessage("Signed out from OpenAI Codex")
			} else {
				vscode.window.showWarningMessage(t("common:warnings.chatGptPlanRevocationUnconfirmed"))
			}
			await provider.postStateToWebviewWithoutClineMessages()
		} catch (error) {
			logger.error(`OpenAI Codex sign out failed: ${error}`)
			vscode.window.showErrorMessage("OpenAI Codex sign out failed.")
		}
	},

	rooCloudManualUrl: async (ctx, message) => {
		const { provider } = ctx
		try {
			if (!message.text) {
				vscode.window.showErrorMessage(t("common:errors.manual_url_empty"))
				return
			}

			// Parse the callback URL to extract parameters
			const callbackUrl = message.text.trim()
			const uri = vscode.Uri.parse(callbackUrl)

			if (!uri.query) {
				throw new Error(t("common:errors.manual_url_no_query"))
			}

			const query = new URLSearchParams(uri.query)
			const code = query.get("code")
			const state = query.get("state")
			const organizationId = query.get("organizationId")

			if (!code || !state) {
				throw new Error(t("common:errors.manual_url_missing_params"))
			}

			// Reuse the existing authentication flow
			await waitForCloudStart()
			await CloudService.instance.handleAuthCallback(
				code,
				state,
				organizationId === "null" ? null : organizationId,
			)

			await provider.postStateToWebviewWithoutClineMessages()
			await provider.postMessageToWebview({ type: "cloudAuthResult", text: "rooCloudManualUrl", success: true })
		} catch (error) {
			logger.error(`ManualUrl#handleAuthCallback failed: ${error}`)
			const errorMessage = error instanceof Error ? error.message : t("common:errors.manual_url_auth_failed")

			// Show error message through VS Code UI
			vscode.window.showErrorMessage(`${t("common:errors.manual_url_auth_error")}: ${errorMessage}`)
			// ...and to the CLI, which mutes VS Code notifications.
			await provider.postMessageToWebview({
				type: "cloudAuthResult",
				text: "rooCloudManualUrl",
				success: false,
				error: errorMessage,
			})
		}
	},

	switchOrganization: async (ctx, message) => {
		const { provider } = ctx
		try {
			const organizationId = message.organizationId ?? null

			// Switch to the new organization context
			await CloudService.instance.switchOrganization(organizationId)

			// Refresh the state to update UI
			await provider.postStateToWebviewWithoutClineMessages()

			// Send success response back to webview
			await provider.postMessageToWebview({
				type: "organizationSwitchResult",
				success: true,
				organizationId: organizationId,
			})
		} catch (error) {
			logger.error(`Organization switch failed: ${error}`)
			const errorMessage = error instanceof Error ? error.message : String(error)

			// Send error response back to webview
			await provider.postMessageToWebview({
				type: "organizationSwitchResult",
				success: false,
				error: errorMessage,
				organizationId: message.organizationId ?? null,
			})

			vscode.window.showErrorMessage(`Failed to switch organization: ${errorMessage}`)
		}
	},

	requestOpenAiCodexModels: async (ctx) => {
		const { provider } = ctx
		try {
			const { openAiCodexOAuthManager } = await import("../../../integrations/openai-codex/oauth")
			const accessToken = await openAiCodexOAuthManager.getAccessToken()
			if (!accessToken) {
				provider.postMessageToWebview({ type: "openAiCodexModels", error: "Not signed in with ChatGPT" })
				return
			}
			const { fetchChatGptPlanModelIds } = await import("../../../integrations/openai-codex/models")
			const modelIds = await fetchChatGptPlanModelIds(accessToken)
			provider.postMessageToWebview({ type: "openAiCodexModels", values: { modelIds } })
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`Error listing the ChatGPT plan models: ${errorMessage}`)
			provider.postMessageToWebview({ type: "openAiCodexModels", error: errorMessage })
		}
	},

	requestCloudTasks: async (ctx, message) => {
		const { provider } = ctx
		const requestIdField = message.requestId !== undefined ? { requestId: message.requestId } : {}
		try {
			await waitForCloudStart()
			const cloudAPI = CloudService.hasInstance() ? CloudService.instance.cloudAPI : null
			if (!cloudAPI || !CloudService.instance.isAuthenticated()) {
				await provider.postMessageToWebview({
					type: "cloudTasks",
					...requestIdField,
					error: t("common:errors.share_auth_required"),
				})
				return
			}
			const cloudTasks = await cloudAPI.listCloudTasks(message.cloudTaskQuery)
			await provider.postMessageToWebview({ type: "cloudTasks", ...requestIdField, cloudTasks })
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`[requestCloudTasks] Failed to list cloud tasks: ${errorMessage}`)
			await provider.postMessageToWebview({ type: "cloudTasks", ...requestIdField, error: errorMessage })
		}
	},

	deleteCloudTask: async (ctx, message) => {
		const { provider } = ctx
		const taskId = message.taskId ?? ""
		if (!isSafeTaskId(taskId)) {
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "delete",
					taskId,
					success: false,
					error: "Invalid task ID",
				},
			})
			return
		}
		try {
			await waitForCloudStart()
			const cloudAPI = CloudService.hasInstance() ? CloudService.instance.cloudAPI : null
			if (!cloudAPI || !CloudService.instance.isAuthenticated()) {
				await provider.postMessageToWebview({
					type: "cloudTaskActionResult",
					cloudTaskActionResult: {
						action: "delete",
						taskId,
						success: false,
						error: t("common:errors.share_auth_required"),
					},
				})
				return
			}
			await cloudAPI.deleteCloudTask(taskId, Boolean(message.includeSubtasks))
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "delete", taskId, success: true },
			})
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`[deleteCloudTask] Failed to delete cloud task ${taskId}: ${errorMessage}`)
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "delete", taskId, success: false, error: errorMessage },
			})
		}
	},

	unshareCloudTask: async (ctx, message) => {
		const { provider } = ctx
		const taskId = message.taskId ?? ""
		if (!isSafeTaskId(taskId)) {
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "unshare",
					taskId,
					success: false,
					error: "Invalid task ID",
				},
			})
			return
		}
		try {
			await waitForCloudStart()
			const cloudAPI = CloudService.hasInstance() ? CloudService.instance.cloudAPI : null
			if (!cloudAPI || !CloudService.instance.isAuthenticated()) {
				await provider.postMessageToWebview({
					type: "cloudTaskActionResult",
					cloudTaskActionResult: {
						action: "unshare",
						taskId,
						success: false,
						error: t("common:errors.share_auth_required"),
					},
				})
				return
			}
			await cloudAPI.unshareTask(taskId)
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "unshare", taskId, success: true },
			})
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`[unshareCloudTask] Failed to unshare cloud task ${taskId}: ${errorMessage}`)
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "unshare", taskId, success: false, error: errorMessage },
			})
		}
	},

	openCloudTask: async (ctx, message) => {
		const { provider } = ctx
		const taskId = message.taskId ?? ""
		if (!isSafeTaskId(taskId)) {
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "open",
					taskId,
					success: false,
					error: "Invalid task ID",
				},
			})
			return
		}
		const rawBaseUrl = getTumbleCodeApiUrl()
		let baseUrlEnd = rawBaseUrl.length
		while (baseUrlEnd > 0 && rawBaseUrl[baseUrlEnd - 1] === "/") {
			baseUrlEnd--
		}
		const targetUrl = validateCloudUrl(`${rawBaseUrl.slice(0, baseUrlEnd)}/app/tasks/${encodeURIComponent(taskId)}`)
		if (!targetUrl) {
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "open",
					taskId,
					success: false,
					error: "Invalid cloud task URL",
				},
			})
			return
		}
		try {
			const opened = await vscode.env.openExternal(vscode.Uri.parse(targetUrl))
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "open",
					taskId,
					success: opened,
					...(opened ? {} : { error: "Failed to open cloud task in browser" }),
				},
			})
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`[openCloudTask] Failed to open cloud task ${taskId}: ${errorMessage}`)
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "open", taskId, success: false, error: errorMessage },
			})
		}
	},

	copyCloudShareUrl: async (ctx, message) => {
		const { provider } = ctx
		const taskId = message.taskId ?? ""
		if (taskId !== "" && !isSafeTaskId(taskId)) {
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "copyShareUrl",
					taskId,
					success: false,
					error: "Invalid task ID",
				},
			})
			return
		}
		const shareUrl = message.shareUrl?.trim() ?? ""
		const validatedUrl = shareUrl ? validateCloudUrl(shareUrl) : null
		if (!validatedUrl) {
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "copyShareUrl",
					taskId,
					success: false,
					error: "Invalid share URL",
				},
			})
			return
		}
		try {
			await vscode.env.clipboard.writeText(validatedUrl)
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "copyShareUrl", taskId, success: true },
			})
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`[copyCloudShareUrl] Failed to copy share URL: ${errorMessage}`)
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "copyShareUrl", taskId, success: false, error: errorMessage },
			})
		}
	},

	handoffCloudTask: async (ctx, message) => {
		const { provider } = ctx
		const taskId = message.taskId ?? ""
		if (!isSafeTaskId(taskId)) {
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: {
					action: "handoff",
					taskId,
					success: false,
					error: "Invalid task ID",
				},
			})
			return
		}
		try {
			await waitForCloudStart()
			const cloudAPI = CloudService.hasInstance() ? CloudService.instance.cloudAPI : null
			if (!cloudAPI || !CloudService.instance.isAuthenticated()) {
				await provider.postMessageToWebview({
					type: "cloudTaskActionResult",
					cloudTaskActionResult: {
						action: "handoff",
						taskId,
						success: false,
						error: t("common:errors.share_auth_required"),
					},
				})
				return
			}
			const handoff = await cloudAPI.getCloudTaskHandoff(taskId, { includeMessages: true })
			const prompt = buildCloudHandoffPrompt(handoff)
			await provider.createTask(prompt)
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "handoff", taskId, success: true },
			})
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error)
			logger.error(`[handoffCloudTask] Failed to hand off cloud task ${taskId}: ${errorMessage}`)
			await provider.postMessageToWebview({
				type: "cloudTaskActionResult",
				cloudTaskActionResult: { action: "handoff", taskId, success: false, error: errorMessage },
			})
		}
	},
}
