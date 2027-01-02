import React from "react"
import { Check, ListChecks, LayoutList, Settings, ShieldCheck, ShieldAlert, Zap, X } from "lucide-react"

import { vscode } from "@/utils/vscode"

import { cn } from "@/lib/utils"

import { useExtensionSelector } from "@/context/ExtensionStateContext"

import { useAppTranslation } from "@/i18n/TranslationContext"

import { useAutoApprovalToggles } from "@/hooks/useAutoApprovalToggles"
import { useAutoApprovalState } from "@/hooks/useAutoApprovalState"
import { isElevatedAutoApproval } from "@/hooks/useAutoApproveFrameAccent"

import { useRooPortal } from "@/components/ui/hooks/useRooPortal"

import { Popover, PopoverContent, PopoverTrigger, StandardTooltip, ToggleSwitch, Button } from "@/components/ui"

import { AutoApproveSetting, autoApproveSettingsConfig, isAutoApproveForced } from "../settings/AutoApproveToggle"
import { AutoApproveModeSelector } from "../settings/AutoApproveModeSelector"

import { SETTINGS_DEFAULTS, type AutoApprovalMode } from "@tumble-code/types"

interface AutoApproveDropdownProps {
	disabled?: boolean
	triggerClassName?: string
}

export const AutoApproveDropdown = ({ disabled = false, triggerClassName = "" }: AutoApproveDropdownProps) => {
	const [open, setOpen] = React.useState(false)
	const portalContainer = useRooPortal("roo-portal")
	const { t } = useAppTranslation()

	// P1: narrow slices.
	const autoApprovalEnabled = useExtensionSelector((s) => s.autoApprovalEnabled)
	const setAutoApprovalEnabled = useExtensionSelector((s) => s.setAutoApprovalEnabled)
	const autoApprovalMode = useExtensionSelector((s) => s.autoApprovalMode) ?? "default"
	const setAutoApprovalMode = useExtensionSelector((s) => s.setAutoApprovalMode)
	const setAlwaysAllowReadOnly = useExtensionSelector((s) => s.setAlwaysAllowReadOnly)
	const setAlwaysAllowWrite = useExtensionSelector((s) => s.setAlwaysAllowWrite)
	const setAlwaysAllowExecute = useExtensionSelector((s) => s.setAlwaysAllowExecute)
	const setAlwaysAllowMcp = useExtensionSelector((s) => s.setAlwaysAllowMcp)
	const setAlwaysAllowModeSwitch = useExtensionSelector((s) => s.setAlwaysAllowModeSwitch)
	const setAlwaysAllowSubtasks = useExtensionSelector((s) => s.setAlwaysAllowSubtasks)
	const setAlwaysApprovePlan = useExtensionSelector((s) => s.setAlwaysApprovePlan)
	const setAlwaysAllowFollowupQuestions = useExtensionSelector((s) => s.setAlwaysAllowFollowupQuestions)

	const toggles = useAutoApprovalToggles()

	const onAutoApproveToggle = React.useCallback(
		(key: AutoApproveSetting, value: boolean) => {
			vscode.postMessage({ type: "updateSettings", updatedSettings: { [key]: value } })

			switch (key) {
				case "alwaysAllowReadOnly":
					setAlwaysAllowReadOnly(value)
					break
				case "alwaysAllowWrite":
					setAlwaysAllowWrite(value)
					break
				case "alwaysAllowExecute":
					setAlwaysAllowExecute(value)
					break
				case "alwaysAllowMcp":
					setAlwaysAllowMcp(value)
					break
				case "alwaysAllowModeSwitch":
					setAlwaysAllowModeSwitch(value)
					break
				case "alwaysAllowSubtasks":
					setAlwaysAllowSubtasks(value)
					break
				case "alwaysApprovePlan":
					setAlwaysApprovePlan(value)
					break
				case "alwaysAllowFollowupQuestions":
					setAlwaysAllowFollowupQuestions(value)
					break
			}

			// If enabling any option, ensure autoApprovalEnabled is true.
			if (value && !autoApprovalEnabled) {
				setAutoApprovalEnabled(true)
				vscode.postMessage({ type: "autoApprovalEnabled", bool: true })
			}
		},
		[
			autoApprovalEnabled,
			setAlwaysAllowReadOnly,
			setAlwaysAllowWrite,
			setAlwaysAllowExecute,
			setAlwaysAllowMcp,
			setAlwaysAllowModeSwitch,
			setAlwaysAllowSubtasks,
			setAlwaysApprovePlan,
			setAlwaysAllowFollowupQuestions,
			setAutoApprovalEnabled,
		],
	)

	const handleSetAll = React.useCallback(
		(value: boolean) => {
			const updatedSettings = Object.fromEntries(
				Object.keys(autoApproveSettingsConfig).map((key) => [key, value]),
			) as Partial<Record<AutoApproveSetting, boolean>>
			vscode.postMessage({ type: "updateSettings", updatedSettings })

			setAlwaysAllowReadOnly(value)
			setAlwaysAllowWrite(value)
			setAlwaysAllowExecute(value)
			setAlwaysAllowMcp(value)
			setAlwaysAllowModeSwitch(value)
			setAlwaysAllowSubtasks(value)
			setAlwaysApprovePlan(value)
			setAlwaysAllowFollowupQuestions(value)

			if (value && !autoApprovalEnabled) {
				setAutoApprovalEnabled(true)
				vscode.postMessage({ type: "autoApprovalEnabled", bool: true })
			}
		},
		[
			autoApprovalEnabled,
			setAlwaysAllowReadOnly,
			setAlwaysAllowWrite,
			setAlwaysAllowExecute,
			setAlwaysAllowMcp,
			setAlwaysAllowModeSwitch,
			setAlwaysAllowSubtasks,
			setAlwaysApprovePlan,
			setAlwaysAllowFollowupQuestions,
			setAutoApprovalEnabled,
		],
	)

	const handleSelectAll = React.useCallback(() => {
		handleSetAll(true)
	}, [handleSetAll])

	const handleSelectNone = React.useCallback(() => {
		handleSetAll(false)
	}, [handleSetAll])

	const handleOpenSettings = React.useCallback(
		() =>
			window.postMessage({ type: "action", action: "settingsButtonClicked", values: { section: "autoApprove" } }),
		[],
	)

	// Handle the main auto-approval toggle
	const handleAutoApprovalToggle = React.useCallback(() => {
		const newValue = !(autoApprovalEnabled ?? SETTINGS_DEFAULTS.autoApprovalEnabled)
		setAutoApprovalEnabled(newValue)
		vscode.postMessage({ type: "autoApprovalEnabled", bool: newValue })
	}, [autoApprovalEnabled, setAutoApprovalEnabled])

	// Handle the auto-approval mode selector (default / bypass / autonomous)
	const handleModeChange = React.useCallback(
		(mode: AutoApprovalMode) => {
			setAutoApprovalMode(mode)
			vscode.postMessage({ type: "updateSettings", updatedSettings: { autoApprovalMode: mode } })

			// Selecting a non-default mode implies auto-approval is active.
			if (mode !== "default" && !autoApprovalEnabled) {
				setAutoApprovalEnabled(true)
				vscode.postMessage({ type: "autoApprovalEnabled", bool: true })
			}
		},
		[autoApprovalEnabled, setAutoApprovalMode, setAutoApprovalEnabled],
	)

	// Calculate enabled and total counts as separate properties
	const settingsArray = Object.values(autoApproveSettingsConfig)

	const enabledCount = React.useMemo(() => {
		return Object.values(toggles).filter((value) => !!value).length
	}, [toggles])

	const totalCount = React.useMemo(() => {
		return Object.keys(toggles).length
	}, [toggles])

	const { effectiveAutoApprovalEnabled } = useAutoApprovalState(toggles, autoApprovalEnabled)

	// A non-default mode is "active" only while auto-approval is on. The trigger box then
	// adopts an orange border, a mode-specific icon, and the mode name instead of a count.
	const isModeActive = isElevatedAutoApproval(effectiveAutoApprovalEnabled, autoApprovalMode)
	const isBypass = isModeActive && autoApprovalMode === "bypass"
	const isAutonomous = isModeActive && autoApprovalMode === "autonomous"

	const TriggerIcon = !effectiveAutoApprovalEnabled ? X : isAutonomous ? Zap : isBypass ? ShieldAlert : ShieldCheck

	const triggerLabel = !effectiveAutoApprovalEnabled
		? t("chat:autoApprove.triggerLabelOff")
		: isAutonomous
			? t("chat:autoApprove.mode.autonomous.label")
			: isBypass
				? t("chat:autoApprove.mode.bypass.label")
				: enabledCount === totalCount
					? t("chat:autoApprove.triggerLabelAll")
					: t("chat:autoApprove.triggerLabel", { count: enabledCount })

	const triggerLabelShort = !effectiveAutoApprovalEnabled
		? t("chat:autoApprove.triggerLabelOffShort")
		: isAutonomous
			? t("chat:autoApprove.mode.autonomous.label")
			: isBypass
				? t("chat:autoApprove.mode.bypass.label")
				: enabledCount === totalCount
					? t("chat:autoApprove.triggerLabelAll")
					: enabledCount

	const tooltipText = isAutonomous
		? t("chat:autoApprove.mode.autonomous.description")
		: isBypass
			? t("chat:autoApprove.mode.bypass.description")
			: !effectiveAutoApprovalEnabled || enabledCount === 0
				? t("chat:autoApprove.tooltipManage")
				: t("chat:autoApprove.tooltipStatus", {
						toggles: settingsArray
							.filter((setting) => toggles[setting.key])
							.map((setting) => t(setting.labelKey))
							.join(", "),
					})

	return (
		<Popover open={open} onOpenChange={setOpen} data-testid="auto-approve-dropdown-root">
			<StandardTooltip content={tooltipText}>
				<PopoverTrigger
					disabled={disabled}
					data-testid="auto-approve-dropdown-trigger"
					className={cn(
						"inline-flex items-center gap-1.5 relative whitespace-nowrap h-[22px] px-[7px] text-xs rounded-control",
						"bg-transparent border text-vscode-foreground",
						"transition-colors duration-150 focus:outline-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-vscode-focusBorder",
						"max-[300px]:shrink-0",
						// Bypass / autonomous: the same orange the popover and composer frames turn to.
						isModeActive ? "border-orange-600 text-orange-500" : "border-frame",
						disabled
							? "opacity-50 cursor-not-allowed"
							: cn("hover:bg-surface-hover cursor-pointer", !isModeActive && "hover:border-frame-hover"),
						triggerClassName,
					)}>
					<TriggerIcon className="size-3 flex-shrink-0" />

					<span className="hidden min-[300px]:inline truncate min-w-0">{triggerLabel}</span>
					<span className="inline min-[300px]:hidden min-w-0">{triggerLabelShort}</span>
				</PopoverTrigger>
			</StandardTooltip>
			<PopoverContent
				align="start"
				sideOffset={4}
				container={portalContainer}
				className="p-0 overflow-hidden w-[min(440px,calc(100vw-2rem))]"
				onOpenAutoFocus={(e) => e.preventDefault()}>
				<div className="flex flex-col w-full">
					{/* Header with description */}
					<div className="p-3 border-b border-frame">
						<div className="flex items-center justify-between gap-1 pr-1 pb-2">
							<h4 className="m-0 font-bold text-base text-vscode-foreground">
								{t("chat:autoApprove.title")}
							</h4>
							<button
								type="button"
								aria-label={t("settings:header.title")}
								onClick={handleOpenSettings}
								className="inline-flex items-center justify-center p-0.5 mb-0.5 mr-1 bg-transparent border-0 rounded-control cursor-pointer text-vscode-descriptionForeground hover:text-vscode-foreground focus-ring">
								<Settings className="size-4" aria-hidden="true" />
							</button>
						</div>
						<p className="m-0 text-xs text-vscode-descriptionForeground">
							{t("chat:autoApprove.description")}
						</p>
					</div>
					{/* Mode selector: default / bypass / autonomous.
					    Not gated by the master toggle: picking Bypass/Autonomous enables it. */}
					<div className="px-3 pt-3">
						<AutoApproveModeSelector
							mode={autoApprovalMode}
							onChange={handleModeChange}
							disabled={disabled}
						/>
					</div>
					<div className="grid grid-cols-1 min-[340px]:grid-cols-2 gap-x-2 gap-y-2 p-3">
						{settingsArray.map(({ key, labelKey, descriptionKey, icon }) => {
							const forced = isAutoApproveForced(autoApprovalMode, key)
							const isEnabled = forced || toggles[key]
							return (
								<StandardTooltip
									key={key}
									content={forced ? t("chat:autoApprove.mode.forcedHint") : t(descriptionKey)}>
									<Button
										variant="ghost"
										onClick={() => onAutoApproveToggle(key, !toggles[key])}
										className={cn(
											"flex items-center gap-2 h-[28px] px-2 text-sm font-normal text-left justify-start",
											"border rounded-control text-vscode-foreground hover:text-vscode-foreground",
											"transition-colors duration-150",
											!effectiveAutoApprovalEnabled &&
												"opacity-50 cursor-not-allowed hover:opacity-50",
											// Off: outlined like an input. On: the selection tint with a focus-colour frame.
											!isEnabled &&
												"bg-transparent border-input-frame hover:bg-surface-hover hover:border-input-frame-hover",
											isEnabled &&
												!forced &&
												"bg-selected border-vscode-focusBorder hover:bg-selected",
											// Forced on by bypass / autonomous: orange tint and frame, not clickable.
											forced &&
												"bg-orange-600/15 border-orange-600 hover:bg-orange-600/15 disabled:opacity-100 cursor-default",
										)}
										disabled={!effectiveAutoApprovalEnabled || forced}
										data-testid={`auto-approve-${key}`}>
										<span
											className={`codicon codicon-${icon} text-sm flex-shrink-0`}
											aria-hidden="true"
										/>
										<span className="flex-1 truncate">{t(labelKey)}</span>
										{isEnabled && (
											<Check
												aria-hidden="true"
												className={cn(
													"flex-shrink-0",
													forced ? "text-orange-500" : "text-vscode-focusBorder",
												)}
											/>
										)}
									</Button>
								</StandardTooltip>
							)
						})}
					</div>

					{/* Bottom bar with Select All/None buttons */}
					<div className="flex flex-row items-center justify-between px-2 py-2 border-t border-frame">
						<div className="flex flex-row gap-1">
							<Button
								variant="ghost"
								size="sm"
								aria-label={t("chat:autoApprove.selectAll")}
								onClick={handleSelectAll}
								disabled={!effectiveAutoApprovalEnabled}
								className={cn(
									"gap-1 h-[22px] px-2 text-xs",
									!effectiveAutoApprovalEnabled && "opacity-50 hover:opacity-50 cursor-not-allowed",
								)}>
								<ListChecks className="w-3.5 h-3.5" />
								<span>{t("chat:autoApprove.all")}</span>
							</Button>
							<Button
								variant="ghost"
								size="sm"
								aria-label={t("chat:autoApprove.selectNone")}
								onClick={handleSelectNone}
								disabled={!effectiveAutoApprovalEnabled}
								className={cn(
									"gap-1 h-[22px] px-2 text-xs",
									!effectiveAutoApprovalEnabled && "opacity-50 hover:opacity-50 cursor-not-allowed",
								)}>
								<LayoutList className="w-3.5 h-3.5" />
								<span>{t("chat:autoApprove.none")}</span>
							</Button>
						</div>

						<label
							className="flex items-center gap-2 pr-2 cursor-pointer"
							onClick={(e) => {
								// Prevent label click when clicking on the toggle switch itself
								if ((e.target as HTMLElement).closest('[role="switch"]')) {
									e.preventDefault()
									return
								}
								handleAutoApprovalToggle()
							}}>
							<ToggleSwitch
								checked={effectiveAutoApprovalEnabled}
								aria-label={t("chat:autoApprove.toggleAriaLabel")}
								onChange={handleAutoApprovalToggle}
							/>
							<span className={cn("text-sm font-bold select-none")}>{t("chat:autoApprove.enabled")}</span>
						</label>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}
