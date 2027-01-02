import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react"
import {
	Activity,
	AlertCircle,
	ArrowRight,
	BarChart3,
	Check,
	Copy,
	ExternalLink,
	Info,
	ListTodo,
	Lock,
	LogOut,
	Server,
} from "lucide-react"

import type {
	CloudUserInfo,
	CloudOrganizationMembership,
	ExtensionMessage,
	RemoteControlStatus,
} from "@tumble-code/types"

import { Input, Spinner, StandardTooltip } from "@src/components/ui"
import { Button } from "@/components/ui/button"
import { ToggleSwitch } from "@/components/ui/toggle-switch"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionSelector } from "@src/context/ExtensionStateContext"
import { useCopyToClipboard } from "@src/utils/clipboard"
import { onExtensionMessage } from "@src/utils/extensionBus"
import { vscode } from "@src/utils/vscode"
import { PRODUCTION_TUMBLE_CODE_API_URL } from "@src/hooks/useOrganizationSwitch"
import { cn } from "@/lib/utils"

import { Tab, TabContent, TabHeader, TabTitle } from "../common/Tab"
import { renderCloudBenefitsContent } from "./CloudUpsellDialog"
import { OrganizationSwitcher } from "./OrganizationSwitcher"

type CloudViewProps = {
	userInfo: CloudUserInfo | null
	isAuthenticated: boolean
	cloudApiUrl?: string
	organizations?: CloudOrganizationMembership[]
	onDone?: () => void
}

const isValidCallbackUrl = (raw: string): boolean => {
	const trimmed = raw.trim()
	return trimmed.length > 0 && trimmed.includes("://") && trimmed.includes("/auth/clerk/callback")
}

const remoteControlDotClass = (status: RemoteControlStatus): string => {
	switch (status) {
		case "connected":
			return "bg-[var(--status-done)]"
		case "connecting":
			return "bg-[var(--status-waiting)]"
		case "offline":
			return "bg-[var(--status-failed)]"
		case "off":
		default:
			return "bg-vscode-descriptionForeground"
	}
}

export const CloudView = ({
	userInfo,
	isAuthenticated,
	cloudApiUrl,
	organizations = [],
	onDone = () => {},
}: CloudViewProps) => {
	const { t } = useAppTranslation()
	const taskSyncEnabled = useExtensionSelector((s) => s.taskSyncEnabled)
	const setTaskSyncEnabled = useExtensionSelector((s) => s.setTaskSyncEnabled)
	const remoteControlStatus = useExtensionSelector((s) => s.remoteControlStatus) ?? "off"
	const { copyWithFeedback, showCopyFeedback } = useCopyToClipboard()
	const manualUrlInputRef = useRef<HTMLInputElement | null>(null)
	// Manual URL entry and auth recovery state.
	const [authInProgress, setAuthInProgress] = useState(false)
	const [showManualEntry, setShowManualEntry] = useState(false)
	const [manualUrl, setManualUrl] = useState("")
	const [manualUrlError, setManualUrlError] = useState<string | null>(null)
	const [authError, setAuthError] = useState<string | null>(null)

	// A completed sign-in ends the sign-in progress, errors, and manual URL entry.
	const [prevIsAuthenticated, setPrevIsAuthenticated] = useState(isAuthenticated)
	if (isAuthenticated !== prevIsAuthenticated) {
		setPrevIsAuthenticated(isAuthenticated)
		if (isAuthenticated) {
			setAuthInProgress(false)
			setShowManualEntry(false)
			setManualUrlError(null)
			setAuthError(null)
		}
	}

	// Subscribe to host auth results so errors stop the spinner immediately.
	useEffect(() => {
		return onExtensionMessage("cloudAuthResult", (message: ExtensionMessage) => {
			if (message.type !== "cloudAuthResult") return
			if (message.success === false) {
				setAuthInProgress(false)
				setAuthError(message.error || t("cloud:authError"))
			} else if (message.text === "rooCloudSignIn" || message.text === "rooCloudManualUrl") {
				setAuthError(null)
			}
		})
	}, [t])

	// Focus the manual URL input when it becomes visible.
	useEffect(() => {
		if (showManualEntry && manualUrlInputRef.current) {
			setTimeout(() => {
				manualUrlInputRef.current?.focus()
			}, 50)
		}
	}, [showManualEntry])

	const baseUrl = (cloudApiUrl || PRODUCTION_TUMBLE_CODE_API_URL).replace(/\/+$/, "")
	const isSelfHosted = Boolean(cloudApiUrl && baseUrl !== PRODUCTION_TUMBLE_CODE_API_URL)
	const avatarInitial = (userInfo?.name?.charAt(0) || userInfo?.email?.charAt(0) || "?").toUpperCase()

	const submitManualUrl = (raw: string) => {
		const trimmed = raw.trim()
		if (!isValidCallbackUrl(trimmed)) {
			setManualUrlError(t("cloud:invalidCallbackUrl"))
			return
		}
		setManualUrlError(null)
		setAuthError(null)
		setAuthInProgress(true)
		vscode.postMessage({ type: "rooCloudManualUrl", text: trimmed })
	}

	const handleConnectClick = () => {
		setAuthError(null)
		setManualUrlError(null)
		vscode.postMessage({ type: "rooCloudSignIn" })
		setAuthInProgress(true)
	}

	const handleManualUrlChange = (e: ChangeEvent<HTMLInputElement>) => {
		const url = e.target.value
		setManualUrl(url)
		if (manualUrlError) {
			setManualUrlError(null)
		}

		// Auto-trigger authentication when a complete URL is pasted (with slight delay to ensure full paste is
		// processed). Only a paste: typing the URL by hand goes through Enter or Connect.
		if ((e.nativeEvent as InputEvent).inputType !== "insertFromPaste") return
		setTimeout(() => {
			if (isValidCallbackUrl(url)) {
				vscode.postMessage({ type: "rooCloudManualUrl", text: url.trim() })
			}
		}, 100)
	}

	const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Enter") {
			submitManualUrl(manualUrl)
		}
	}

	const handleShowManualEntry = () => {
		setShowManualEntry(true)
		setManualUrlError(null)
	}

	const handleReset = () => {
		setAuthInProgress(false)
		setShowManualEntry(false)
		setManualUrl("")
		setManualUrlError(null)
		setAuthError(null)
	}

	const handleLogoutClick = () => {
		vscode.postMessage({ type: "rooCloudSignOut" })
	}

	const openCloudPath = (suffix: string) => {
		vscode.postMessage({ type: "openExternal", url: `${baseUrl}${suffix}` })
	}

	const handleOpenCloudUrl = () => {
		if (cloudApiUrl) {
			vscode.postMessage({ type: "openExternal", url: cloudApiUrl })
		}
	}

	const handleTaskSyncToggle = () => {
		const newValue = !taskSyncEnabled
		setTaskSyncEnabled(newValue)
		vscode.postMessage({ type: "taskSyncEnabled", bool: newValue })
	}

	const serverRow = isSelfHosted && cloudApiUrl && (
		<div className="flex items-center justify-between gap-2 text-xs pt-2 border-t border-frame">
			<div className="flex items-center gap-1.5 min-w-0">
				<Server className="size-3.5 shrink-0 text-vscode-descriptionForeground" aria-hidden="true" />
				<span className="text-vscode-descriptionForeground shrink-0">{t("cloud:cloudUrlPillLabel")}</span>
				<button
					type="button"
					onClick={handleOpenCloudUrl}
					className="text-vscode-textLink-foreground hover:text-vscode-textLink-activeForeground underline cursor-pointer bg-transparent border-none p-0 truncate focus-ring">
					{cloudApiUrl}
				</button>
			</div>
			<StandardTooltip content={showCopyFeedback ? t("cloud:copiedUrl") : t("cloud:copyUrl")}>
				<Button
					variant="ghost"
					size="icon"
					className="size-6 shrink-0"
					aria-label={t("cloud:copyUrl")}
					onClick={() => copyWithFeedback(cloudApiUrl)}>
					{showCopyFeedback ? <Check className="size-3" /> : <Copy className="size-3" />}
				</Button>
			</StandardTooltip>
		</div>
	)

	return (
		<Tab>
			<TabHeader>
				<TabTitle title={t("cloud:title")} backLabel={t("settings:common.done")} onBack={onDone} />
			</TabHeader>
			<TabContent className="px-gutter py-4">
				{isAuthenticated ? (
					<div className="flex flex-col gap-3 max-w-140">
						{/* Compact Account Card */}
						{userInfo && (
							<div className="flex flex-col gap-3 p-3 bg-surface border border-frame rounded-control">
								<div className="flex items-center gap-3 min-w-0">
									<div className="size-9 shrink-0 overflow-hidden rounded-control">
										{userInfo?.picture ? (
											<img
												src={userInfo.picture}
												alt={t("cloud:profilePicture")}
												className="w-full h-full object-cover"
											/>
										) : (
											<div className="w-full h-full flex items-center justify-center bg-vscode-button-background text-vscode-button-foreground text-sm font-medium">
												{avatarInitial}
											</div>
										)}
									</div>
									<div className="min-w-0 flex-1">
										{userInfo.name && (
											<h2 className="text-sm font-medium text-vscode-foreground my-0 truncate">
												{userInfo.name}
											</h2>
										)}
										{userInfo?.email && (
											<p className="text-xs text-vscode-descriptionForeground my-0 truncate">
												{userInfo.email}
											</p>
										)}
									</div>
								</div>
								<div className="w-full">
									<OrganizationSwitcher
										userInfo={userInfo}
										organizations={organizations}
										cloudApiUrl={cloudApiUrl}
									/>
								</div>
							</div>
						)}

						{/* Remote Control & Server Card */}
						<div className="flex flex-col gap-2 p-3 bg-surface border border-frame rounded-control">
							<div className="flex items-center justify-between gap-2 text-sm">
								<span className="flex items-center gap-2 font-medium text-vscode-foreground">
									<Activity
										className="size-3.5 text-vscode-descriptionForeground"
										aria-hidden="true"
									/>
									{t("cloud:remoteControl")}
								</span>
								<span className="flex items-center gap-1.5 text-xs text-vscode-descriptionForeground">
									<span
										aria-hidden="true"
										className={cn(
											"size-2 shrink-0 rounded-control",
											remoteControlDotClass(remoteControlStatus),
										)}
									/>
									{t(`cloud:remoteControlStatus.${remoteControlStatus}`)}
								</span>
							</div>
							{serverRow}
						</div>

						{/* Task Sync Card */}
						<div className="flex flex-col gap-1.5 p-3 bg-surface border border-frame rounded-control">
							<div className="flex items-center gap-2.5">
								<ToggleSwitch
									checked={taskSyncEnabled}
									onChange={handleTaskSyncToggle}
									size="medium"
									aria-label={t("cloud:taskSync")}
									data-testid="task-sync-toggle"
									disabled={!!userInfo?.organizationId}
								/>
								<span className="font-medium text-sm text-vscode-foreground flex items-center gap-1.5">
									{t("cloud:taskSync")}
								</span>
								{userInfo?.organizationId && (
									<StandardTooltip content={t("cloud:taskSyncManagedByOrganization")}>
										<span className="inline-flex items-center justify-center p-1 bg-vscode-badge-background text-vscode-badge-foreground/80 rounded-control cursor-help">
											<Lock className="size-3 block" />
										</span>
									</StandardTooltip>
								)}
							</div>
							<div className="text-vscode-descriptionForeground text-xs">
								{t("cloud:taskSyncDescription")}
							</div>
						</div>

						<div className="flex items-start gap-1.5 text-vscode-descriptionForeground text-xs px-0.5">
							<Info
								className="size-3.5 shrink-0 mt-0.5 text-vscode-descriptionForeground"
								aria-hidden="true"
							/>
							<span>{t("cloud:usageMetricsAlwaysReported")}</span>
						</div>

						{/* Primary Dashboard + Quick Jumps + Sign Out */}
						<div className="flex flex-col gap-2 pt-1">
							<Button variant="primary" onClick={() => openCloudPath("/app")} className="w-full">
								<ExternalLink className="size-3.5" aria-hidden="true" />
								{t("cloud:openDashboard")}
							</Button>
							<div className="grid grid-cols-3 gap-2">
								<Button variant="secondary" size="sm" onClick={() => openCloudPath("/app")}>
									<ListTodo className="size-3.5" aria-hidden="true" />
									{t("cloud:quickLinks.tasks")}
								</Button>
								<Button variant="secondary" size="sm" onClick={() => openCloudPath("/app/metrics")}>
									<BarChart3 className="size-3.5" aria-hidden="true" />
									{t("cloud:quickLinks.metrics")}
								</Button>
								<Button variant="secondary" size="sm" onClick={() => openCloudPath("/app/diagnostics")}>
									<AlertCircle className="size-3.5" aria-hidden="true" />
									{t("cloud:quickLinks.problems")}
								</Button>
							</div>
							<Button
								variant="ghost"
								size="sm"
								onClick={handleLogoutClick}
								className="self-start text-vscode-descriptionForeground hover:text-vscode-foreground mt-1">
								<LogOut className="size-3.5" aria-hidden="true" />
								{t("cloud:logOut")}
							</Button>
						</div>
					</div>
				) : (
					<div className="flex flex-col items-start gap-3 max-w-sm">
						<div className={cn("w-full", authInProgress && "opacity-50")}>
							{renderCloudBenefitsContent(t, { compact: true })}
						</div>

						{authError && (
							<div
								role="alert"
								data-testid="cloud-auth-error"
								className="flex flex-col gap-2 w-full p-2.5 bg-surface border border-vscode-errorForeground/60 rounded-control text-xs text-vscode-errorForeground">
								<div className="flex items-start gap-2">
									<AlertCircle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
									<span>{authError}</span>
								</div>
								<div className="flex items-center gap-2">
									<Button variant="secondary" size="sm" onClick={handleConnectClick}>
										{t("cloud:retry")}
									</Button>
									<Button variant="ghost" size="sm" onClick={handleShowManualEntry}>
										{t("cloud:havingTrouble")}
									</Button>
								</div>
							</div>
						)}

						{!authInProgress && !showManualEntry && (
							<Button variant="primary" onClick={handleConnectClick}>
								{t("cloud:connect")}
								<ArrowRight />
							</Button>
						)}

						{authInProgress && !showManualEntry && (
							<div className="flex flex-col items-start gap-1">
								<div className="flex items-center gap-2 text-sm text-vscode-descriptionForeground">
									<Spinner className="size-3" />
									{t("cloud:authWaiting")}
								</div>
								<button
									type="button"
									onClick={handleShowManualEntry}
									className="text-sm ml-5 text-vscode-textLink-foreground hover:text-vscode-textLink-activeForeground underline cursor-pointer bg-transparent border-none p-0 focus-ring">
									{t("cloud:havingTrouble")}
								</button>
							</div>
						)}

						{showManualEntry && (
							<div className="flex flex-col gap-2 w-full max-w-80">
								<p className="text-sm text-vscode-descriptionForeground my-0">
									{t("cloud:pasteCallbackUrl")}
								</p>
								<Input
									ref={manualUrlInputRef}
									value={manualUrl}
									onChange={handleManualUrlChange}
									onKeyDown={handleKeyDown}
									placeholder="vscode://QUB-IT.tumble-code/auth/clerk/callback?state=..."
									className="w-full"
									aria-invalid={Boolean(manualUrlError)}
								/>
								{manualUrlError && (
									<p className="text-xs text-vscode-errorForeground my-0" role="alert">
										{manualUrlError}
									</p>
								)}
								<div className="flex items-center gap-2">
									<Button variant="primary" size="sm" onClick={() => submitManualUrl(manualUrl)}>
										{t("cloud:manualConnect")}
									</Button>
									<span className="text-xs text-vscode-descriptionForeground">
										{t("cloud:or")}{" "}
										<button
											type="button"
											onClick={handleReset}
											className="text-xs text-vscode-textLink-foreground hover:text-vscode-textLink-activeForeground underline cursor-pointer bg-transparent border-none p-0 focus-ring">
											{t("cloud:startOver")}
										</button>
									</span>
								</div>
							</div>
						)}

						{isSelfHosted && (
							<div className="w-full mt-2 p-2.5 bg-surface border border-frame rounded-control">
								<div className="flex items-center justify-between gap-2 text-xs">
									<div className="flex items-center gap-1.5 min-w-0">
										<Server
											className="size-3.5 shrink-0 text-vscode-descriptionForeground"
											aria-hidden="true"
										/>
										<span className="text-vscode-descriptionForeground shrink-0">
											{t("cloud:cloudUrlPillLabel")}
										</span>
										<button
											type="button"
											onClick={handleOpenCloudUrl}
											className="text-vscode-textLink-foreground hover:text-vscode-textLink-activeForeground underline cursor-pointer bg-transparent border-none p-0 truncate focus-ring">
											{cloudApiUrl}
										</button>
									</div>
									<StandardTooltip
										content={showCopyFeedback ? t("cloud:copiedUrl") : t("cloud:copyUrl")}>
										<Button
											variant="ghost"
											size="icon"
											className="size-6 shrink-0"
											aria-label={t("cloud:copyUrl")}
											onClick={() => cloudApiUrl && copyWithFeedback(cloudApiUrl)}>
											{showCopyFeedback ? (
												<Check className="size-3" />
											) : (
												<Copy className="size-3" />
											)}
										</Button>
									</StandardTooltip>
								</div>
							</div>
						)}
					</div>
				)}
			</TabContent>
		</Tab>
	)
}
