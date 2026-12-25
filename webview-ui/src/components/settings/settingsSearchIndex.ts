import type { SectionName } from "./SettingsView"

/** Matches the `t` exposed by TranslationContext / useAppTranslation. */
type TranslateFn = (key: string, options?: Record<string, any>) => string

/**
 * A statically declared search-index entry.
 *
 * `labelKey` is resolved with the SAME i18n keys the rendered components use,
 * so a static entry can never drift from the label a `SearchableSetting` would
 * register at runtime (a key change breaks the type-checked key literal, not
 * just the search text).
 *
 * Optional `options` are forwarded to `t` (e.g. the {{primaryMod}}
 * interpolation in the "ui-enter-behavior" label).
 */
export interface StaticSearchEntry {
	settingId: string
	section: SectionName
	labelKey: string
	options?: Record<string, string>
}

/**
 * Settings whose searchability does NOT depend on their section being mounted.
 *
 * Every settings tab title (`tab-*`), every lazy-tab heading (`modes-*`,
 * `mcp-*`), and every individual `SearchableSetting` entry across eager tabs
 * is declared here using the exact same i18n keys the rendered components use,
 * so searching from any tab finds every setting immediately. Runtime
 * `SearchableSetting` registrations deduplicate by `settingId`.
 */
export const STATIC_SEARCH_INDEX: StaticSearchEntry[] = [
	// Tab titles — every settings tab is searchable without being mounted.
	{ settingId: "tab-providers", section: "providers", labelKey: "settings:sections.providers" },
	{ settingId: "tab-modes", section: "modes", labelKey: "settings:sections.modes" },
	{ settingId: "tab-skills", section: "skills", labelKey: "settings:sections.skills" },
	{ settingId: "tab-autoApprove", section: "autoApprove", labelKey: "settings:sections.autoApprove" },
	{ settingId: "tab-mcp", section: "mcp", labelKey: "settings:sections.mcp" },
	{ settingId: "tab-checkpoints", section: "checkpoints", labelKey: "settings:sections.checkpoints" },
	{ settingId: "tab-memory", section: "memory", labelKey: "settings:sections.memory" },
	{ settingId: "tab-web", section: "web", labelKey: "settings:sections.web" },
	{
		settingId: "tab-notifications",
		section: "notifications",
		labelKey: "settings:sections.notifications",
	},
	{
		settingId: "tab-contextManagement",
		section: "contextManagement",
		labelKey: "settings:sections.contextManagement",
	},
	{ settingId: "tab-terminal", section: "terminal", labelKey: "settings:sections.terminal" },
	{ settingId: "tab-prompts", section: "prompts", labelKey: "settings:sections.prompts" },
	{ settingId: "tab-worktrees", section: "worktrees", labelKey: "settings:sections.worktrees" },
	{ settingId: "tab-subagents", section: "subagents", labelKey: "settings:sections.subagents" },
	{ settingId: "tab-ui", section: "ui", labelKey: "settings:sections.ui" },
	{ settingId: "tab-language", section: "language", labelKey: "settings:sections.language" },
	{ settingId: "tab-about", section: "about", labelKey: "settings:sections.about" },

	// Modes tab (lazy chunk — headings from ModesView's own i18n keys).
	{ settingId: "modes-create", section: "modes", labelKey: "prompts:modes.createNewMode" },
	{ settingId: "modes-import", section: "modes", labelKey: "prompts:modes.importMode" },
	{ settingId: "modes-edit-modes-config", section: "modes", labelKey: "prompts:modes.editModesConfig" },
	{ settingId: "modes-edit-global-modes", section: "modes", labelKey: "prompts:modes.editGlobalModes" },
	{ settingId: "modes-edit-project-modes", section: "modes", labelKey: "prompts:modes.editProjectModes" },
	{ settingId: "modes-api-configuration", section: "modes", labelKey: "prompts:apiConfiguration.title" },
	{ settingId: "modes-available-tools", section: "modes", labelKey: "prompts:tools.title" },
	{ settingId: "modes-role-definition", section: "modes", labelKey: "prompts:roleDefinition.title" },
	{ settingId: "modes-when-to-use", section: "modes", labelKey: "prompts:whenToUse.title" },
	{
		settingId: "modes-custom-instructions",
		section: "modes",
		labelKey: "prompts:customInstructions.title",
	},
	{ settingId: "modes-export-mode", section: "modes", labelKey: "prompts:exportMode.title" },
	{
		settingId: "modes-global-custom-instructions",
		section: "modes",
		labelKey: "prompts:globalCustomInstructions.title",
	},
	{
		settingId: "modes-system-prompt-preview",
		section: "modes",
		labelKey: "prompts:systemPrompt.preview",
	},

	// MCP tab (lazy chunk — headings from McpView's own i18n keys).
	{ settingId: "mcp-enable", section: "mcp", labelKey: "mcp:enableToggle.title" },
	{ settingId: "mcp-edit-global", section: "mcp", labelKey: "mcp:editGlobalMCP" },
	{ settingId: "mcp-edit-project", section: "mcp", labelKey: "mcp:editProjectMCP" },
	{ settingId: "mcp-refresh", section: "mcp", labelKey: "mcp:refreshMCP" },
	{ settingId: "mcp-marketplace", section: "mcp", labelKey: "mcp:marketplace" },
	{ settingId: "mcp-network-timeout", section: "mcp", labelKey: "mcp:networkTimeout.label" },
	{
		settingId: "mcp-learn-more-editing-settings",
		section: "mcp",
		labelKey: "mcp:learnMoreEditingSettings",
	},

	// Auto-Approve tab.
	{ settingId: "auto-approve-enabled", section: "autoApprove", labelKey: "settings:autoApprove.enabled" },
	{
		settingId: "auto-approve-readonly-outside-workspace",
		section: "autoApprove",
		labelKey: "settings:autoApprove.readOnly.outsideWorkspace.label",
	},
	{
		settingId: "auto-approve-write-outside-workspace",
		section: "autoApprove",
		labelKey: "settings:autoApprove.write.outsideWorkspace.label",
	},
	{
		settingId: "auto-approve-write-protected",
		section: "autoApprove",
		labelKey: "settings:autoApprove.write.protected.label",
	},
	{
		settingId: "auto-approve-followup-timeout",
		section: "autoApprove",
		labelKey: "settings:autoApprove.followupQuestions.timeoutLabel",
	},
	{
		settingId: "auto-approve-allowed-commands",
		section: "autoApprove",
		labelKey: "settings:autoApprove.execute.allowedCommands",
	},
	{
		settingId: "auto-approve-denied-commands",
		section: "autoApprove",
		labelKey: "settings:autoApprove.execute.deniedCommands",
	},

	// Checkpoints tab.
	{ settingId: "checkpoints-enable", section: "checkpoints", labelKey: "settings:checkpoints.enable.label" },
	{ settingId: "checkpoints-timeout", section: "checkpoints", labelKey: "settings:checkpoints.timeout.label" },

	// Memory tab.
	{ settingId: "memory-enable", section: "memory", labelKey: "settings:memory.enable.label" },
	{ settingId: "memory-recall", section: "memory", labelKey: "settings:memory.recall.label" },
	{ settingId: "memory-directory", section: "memory", labelKey: "settings:memory.directory.label" },
	{
		settingId: "memory-share-claude-code",
		section: "memory",
		labelKey: "settings:memory.shareWithClaudeCode.label",
	},
	{ settingId: "memory-writer-profile", section: "memory", labelKey: "settings:memory.writerProfile.label" },
	{ settingId: "memory-dream-enable", section: "memory", labelKey: "settings:memory.dream.enable.label" },
	{ settingId: "memory-dream-hours", section: "memory", labelKey: "settings:memory.dream.minHours.label" },
	{ settingId: "memory-dream-sessions", section: "memory", labelKey: "settings:memory.dream.minSessions.label" },

	// Web Tools tab.
	{ settingId: "web-enable", section: "web", labelKey: "settings:web.enable.label" },
	{ settingId: "web-searxng-url", section: "web", labelKey: "settings:web.searxngBaseUrl.label" },
	{ settingId: "web-max-results", section: "web", labelKey: "settings:web.maxResults.label" },
	{ settingId: "web-fetch-backend", section: "web", labelKey: "settings:web.fetchBackend.label" },
	{ settingId: "web-crawl4ai-url", section: "web", labelKey: "settings:web.crawl4aiBaseUrl.label" },
	{ settingId: "web-crawl4ai-token", section: "web", labelKey: "settings:web.crawl4aiApiToken.label" },

	// Notifications tab.
	{ settingId: "notifications-sound", section: "notifications", labelKey: "settings:notifications.sound.label" },
	{
		settingId: "notifications-sound-volume",
		section: "notifications",
		labelKey: "settings:notifications.sound.volumeLabel",
	},
	{
		settingId: "notifications-sound-custom-celebration",
		section: "notifications",
		labelKey: "settings:notifications.sound.custom.celebration.label",
	},
	{
		settingId: "notifications-sound-custom-progress_loop",
		section: "notifications",
		labelKey: "settings:notifications.sound.custom.progressLoop.label",
	},
	{
		settingId: "notifications-sound-custom-notification",
		section: "notifications",
		labelKey: "settings:notifications.sound.custom.notification.label",
	},

	// Context Management tab.
	{
		settingId: "context-open-tabs",
		section: "contextManagement",
		labelKey: "settings:contextManagement.openTabs.label",
	},
	{
		settingId: "context-workspace-files",
		section: "contextManagement",
		labelKey: "settings:contextManagement.workspaceFiles.label",
	},
	{
		settingId: "context-max-git-status-files",
		section: "contextManagement",
		labelKey: "settings:contextManagement.maxGitStatusFiles.label",
	},
	{
		settingId: "context-show-rooignored-files",
		section: "contextManagement",
		labelKey: "settings:contextManagement.rooignore.label",
	},
	{
		settingId: "context-enable-subfolder-rules",
		section: "contextManagement",
		labelKey: "settings:contextManagement.enableSubfolderRules.label",
	},
	{
		settingId: "context-max-image-file-size",
		section: "contextManagement",
		labelKey: "settings:contextManagement.maxImageFileSize.label",
	},
	{
		settingId: "context-max-total-image-size",
		section: "contextManagement",
		labelKey: "settings:contextManagement.maxTotalImageSize.label",
	},
	{
		settingId: "context-include-diagnostic-messages",
		section: "contextManagement",
		labelKey: "settings:contextManagement.diagnostics.includeMessages.label",
	},
	{
		settingId: "context-max-diagnostic-messages",
		section: "contextManagement",
		labelKey: "settings:contextManagement.diagnostics.maxMessages.label",
	},
	{
		settingId: "context-write-delay",
		section: "contextManagement",
		labelKey: "settings:contextManagement.diagnostics.delayAfterWrite.label",
	},
	{
		settingId: "context-background-editing",
		section: "contextManagement",
		labelKey: "settings:contextManagement.backgroundEditing.label",
	},
	{
		settingId: "context-include-current-time",
		section: "contextManagement",
		labelKey: "settings:contextManagement.includeCurrentTime.label",
	},
	{
		settingId: "context-include-current-cost",
		section: "contextManagement",
		labelKey: "settings:contextManagement.includeCurrentCost.label",
	},
	{
		settingId: "context-condense-prompt",
		section: "contextManagement",
		labelKey: "prompts:supportPrompts.types.CONDENSE.label",
	},
	{
		settingId: "context-auto-condense",
		section: "contextManagement",
		labelKey: "settings:contextManagement.autoCondenseContext.name",
	},
	{
		settingId: "context-condense-profile",
		section: "contextManagement",
		labelKey: "settings:contextManagement.condenseProfile.label",
	},
	{
		settingId: "context-prune-before-condense",
		section: "contextManagement",
		labelKey: "settings:contextManagement.pruneBeforeCondense.label",
	},
	{
		settingId: "context-prune-tool-result-budget",
		section: "contextManagement",
		labelKey: "settings:contextManagement.pruneToolResultBudget.label",
	},

	// Terminal tab.
	{
		settingId: "terminal-output-preview-size",
		section: "terminal",
		labelKey: "settings:terminal.outputPreviewSize.label",
	},
	{ settingId: "terminal-profile", section: "terminal", labelKey: "settings:terminal.profile.label" },
	{
		settingId: "terminal-shell-integration-disabled",
		section: "terminal",
		labelKey: "settings:terminal.shellIntegrationDisabled.label",
	},
	{ settingId: "terminal-inherit-env", section: "terminal", labelKey: "settings:terminal.inheritEnv.label" },
	{
		settingId: "terminal-shell-integration-timeout",
		section: "terminal",
		labelKey: "settings:terminal.shellIntegrationTimeout.label",
	},
	{ settingId: "terminal-command-delay", section: "terminal", labelKey: "settings:terminal.commandDelay.label" },
	{
		settingId: "terminal-powershell-counter",
		section: "terminal",
		labelKey: "settings:terminal.powershellCounter.label",
	},
	{
		settingId: "terminal-zsh-clear-eol-mark",
		section: "terminal",
		labelKey: "settings:terminal.zshClearEolMark.label",
	},
	{ settingId: "terminal-zsh-oh-my", section: "terminal", labelKey: "settings:terminal.zshOhMy.label" },
	{ settingId: "terminal-zsh-p10k", section: "terminal", labelKey: "settings:terminal.zshP10k.label" },
	{ settingId: "terminal-zdotdir", section: "terminal", labelKey: "settings:terminal.zdotdir.label" },

	// Prompts tab.
	{ settingId: "prompts-support-prompt-select", section: "prompts", labelKey: "settings:sections.prompts" },

	// Subagents tab.
	{
		settingId: "subagents-max-concurrency",
		section: "subagents",
		labelKey: "settings:subagents.maxConcurrency.label",
	},
	{
		settingId: "subagents-followup-timeout",
		section: "subagents",
		labelKey: "settings:subagents.followupTimeout.label",
	},
	{
		settingId: "subagents-context-reminder",
		section: "subagents",
		labelKey: "settings:subagents.contextReminder.label",
	},
	{ settingId: "subagents-context-stop", section: "subagents", labelKey: "settings:subagents.contextStop.label" },

	// UI tab.
	{ settingId: "ui-collapse-thinking", section: "ui", labelKey: "settings:ui.collapseThinking.label" },
	{ settingId: "ui-enter-behavior", section: "ui", labelKey: "settings:ui.requireCtrlEnterToSend.label" },
	{ settingId: "ui-density", section: "ui", labelKey: "settings:ui.density.label" },

	// Language tab.
	{ settingId: "language-select", section: "language", labelKey: "settings:sections.language" },

	// About tab.
	{ settingId: "about-debug-mode", section: "about", labelKey: "settings:about.debugMode.label" },
	{ settingId: "about-manage-settings", section: "about", labelKey: "settings:about.manageSettings" },
]

function getPrimaryMod(): string {
	return typeof navigator !== "undefined" && navigator.platform.toUpperCase().indexOf("MAC") >= 0 ? "⌘" : "Ctrl"
}

/**
 * Resolves the static index into the runtime search-index shape.
 * Kept as a pure function so it is cheaply recomputed when the language
 * changes and trivially unit-testable.
 */
export function resolveStaticSearchIndex(
	t: TranslateFn,
	getSectionLabel: (section: SectionName) => string,
): { settingId: string; section: SectionName; label: string; sectionLabel: string }[] {
	const primaryMod = getPrimaryMod()
	return STATIC_SEARCH_INDEX.map((entry) => {
		const options =
			entry.settingId === "ui-enter-behavior" ? { primaryMod, ...entry.options } : entry.options
		return {
			settingId: entry.settingId,
			section: entry.section,
			label: t(entry.labelKey, options),
			sectionLabel: getSectionLabel(entry.section),
		}
	})
}
