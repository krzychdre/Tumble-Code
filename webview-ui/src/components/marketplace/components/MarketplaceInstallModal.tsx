import React, { useState, useMemo, useEffect } from "react"
import { MarketplaceItem, McpParameter, McpInstallationMethod, type ExtensionMessage } from "@tumble-code/types"
import { isOpenableExternalUrl } from "@tumble-code/core/browser"
import { vscode } from "@/utils/vscode"
import { useAppTranslation } from "@/i18n/TranslationContext"
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { onExtensionMessage } from "@src/utils/extensionBus"

interface MarketplaceInstallModalProps {
	item: MarketplaceItem | null
	isOpen: boolean
	onClose: () => void
	hasWorkspace: boolean
}

/** The global parameters of `item`, overridden by those of installation method `methodIndex`. */
function effectiveParametersOf(item: MarketplaceItem, methodIndex: number): McpParameter[] {
	if (item.type !== "mcp") return []
	const globalParams = item.parameters || []
	let methodParams: McpParameter[] = []

	if (Array.isArray(item.content)) {
		const selectedMethod = item.content[methodIndex] as McpInstallationMethod
		methodParams = selectedMethod?.parameters || []
	}

	const paramMap = new Map<string, McpParameter>()
	globalParams.forEach((p) => paramMap.set(p.key, p))
	methodParams.forEach((p) => paramMap.set(p.key, p))

	return Array.from(paramMap.values())
}

/** One value per parameter of method `methodIndex`: the value typed so far, else empty. */
function parameterValuesFor(
	item: MarketplaceItem,
	methodIndex: number,
	typed: Record<string, string>,
): Record<string, string> {
	return Object.fromEntries(
		effectiveParametersOf(item, methodIndex).map((param) => [param.key, typed[param.key] || ""]),
	)
}

export const MarketplaceInstallModal: React.FC<MarketplaceInstallModalProps> = ({
	item,
	isOpen,
	onClose,
	hasWorkspace,
}) => {
	const { t } = useAppTranslation()
	const [scope, setScope] = useState<"project" | "global">(hasWorkspace ? "project" : "global")
	const effectiveScope: "project" | "global" = hasWorkspace ? scope : "global"
	const [selectedMethodIndex, setSelectedMethodIndex] = useState(0)
	const [parameterValues, setParameterValues] = useState<Record<string, string>>(() =>
		item ? parameterValuesFor(item, 0, {}) : {},
	)
	const [validationError, setValidationError] = useState<string | null>(null)
	const [installationComplete, setInstallationComplete] = useState(false)
	const [isInstalling, setIsInstalling] = useState(false)

	// Another item or reopening starts over cleanly on the first method.
	const [prevItem, setPrevItem] = useState(item)
	const [prevIsOpen, setPrevIsOpen] = useState(isOpen)
	if (item !== prevItem || (isOpen && !prevIsOpen)) {
		setPrevItem(item)
		setPrevIsOpen(isOpen)
		if (item) {
			setSelectedMethodIndex(0)
			setParameterValues(parameterValuesFor(item, 0, {}))
			setValidationError(null)
			setInstallationComplete(false)
			setIsInstalling(false)
		}
	} else if (isOpen !== prevIsOpen) {
		setPrevIsOpen(isOpen)
	}

	// Check if item has multiple installation methods
	const hasMultipleMethods = useMemo(() => {
		return item && item.type !== "skill" && Array.isArray(item.content) && item.content.length > 1
	}, [item])

	// Get installation method names (for display in dropdown)
	const methodNames = useMemo(() => {
		if (!item || item.type === "skill" || !Array.isArray(item.content)) return []

		// Content is an array of McpInstallationMethod objects
		return (item.content as Array<{ name: string; content: string }>).map((method) => method.name)
	}, [item])

	// Get effective parameters for the selected method (global + method-specific)
	const effectiveParameters = useMemo(
		() => (item ? effectiveParametersOf(item, selectedMethodIndex) : []),
		[item, selectedMethodIndex],
	)

	// Get effective prerequisites for the selected method (global + method-specific)
	const effectivePrerequisites = useMemo(() => {
		if (!item) return []

		const globalPrereqs = item.prerequisites || []
		let methodPrereqs: string[] = []

		// Get method-specific prerequisites if content is an array
		if (item.type !== "skill" && Array.isArray(item.content)) {
			const selectedMethod = item.content[selectedMethodIndex] as McpInstallationMethod
			methodPrereqs = selectedMethod?.prerequisites || []
		}

		// Combine and deduplicate prerequisites
		const allPrereqs = [...globalPrereqs, ...methodPrereqs]
		return Array.from(new Set(allPrereqs))
	}, [item, selectedMethodIndex])

	// Listen for installation result messages only while the modal is open
	useEffect(() => {
		if (!isOpen) return

		const handleMessage = (message: ExtensionMessage) => {
			if (message.type === "marketplaceInstallResult" && message.slug === item?.id) {
				setIsInstalling(false)
				if (message.success) {
					// Installation succeeded - show success state
					setInstallationComplete(true)
					setValidationError(null)

					// Request fresh marketplace data to update installed status
					vscode.postMessage({
						type: "fetchMarketplaceData",
					})
				} else {
					// Installation failed - show error
					setValidationError(message.error || "Installation failed")
					setInstallationComplete(false)
				}
			}
		}

		return onExtensionMessage("marketplaceInstallResult", handleMessage)
	}, [isOpen, item?.id])

	const handleInstall = () => {
		if (!item) return

		// Clear previous validation error
		setValidationError(null)

		// Validate required parameters from effective parameters (global + method-specific)
		for (const param of effectiveParameters) {
			// Only validate if parameter is not optional (optional defaults to false)
			if (!param.optional && !parameterValues[param.key]?.trim()) {
				setValidationError(t("marketplace:install.validationRequired", { paramName: param.name }))
				return
			}
		}

		// Prepare parameters - ensure optional parameters have empty string if not provided
		const finalParameters: Record<string, any> = { ...parameterValues }
		for (const param of effectiveParameters) {
			if (param.optional && !finalParameters[param.key]) {
				finalParameters[param.key] = ""
			}
		}

		// Preserve user-supplied _selectedIndex if the item defines a parameter with that key.
		if (hasMultipleMethods && !Object.hasOwn(finalParameters, "_selectedIndex")) {
			finalParameters._selectedIndex = selectedMethodIndex
		}

		setIsInstalling(true)
		// Send install message with parameters
		vscode.postMessage({
			type: "installMarketplaceItem",
			mpItem: item,
			mpInstallOptions: {
				target: effectiveScope,
				parameters: finalParameters,
			},
		})

		// Don't show success immediately - wait for backend result
		// The success state will be shown when installation actually succeeds
		setValidationError(null)
	}

	const handlePostInstallAction = (tab: "mcp" | "modes" | "skills") => {
		const section = tab

		vscode.postMessage({
			type: "switchTab",
			tab: "settings",
			values: { section },
		})

		// Close the modal
		onClose()
	}

	if (!item) return null

	const handleMethodChange = (value: string) => {
		const methodIndex = Number(value)
		setSelectedMethodIndex(methodIndex)
		setParameterValues((prev) => parameterValuesFor(item, methodIndex, prev))
	}

	return (
		<Dialog open={isOpen} onOpenChange={onClose}>
			<DialogContent className="sm:max-w-[500px]">
				<DialogHeader>
					<DialogTitle>
						{installationComplete
							? t("marketplace:install.successTitle", { name: item.name })
							: item.type === "skill"
								? t("marketplace:install.titleSkill", { name: item.name })
								: item.type === "mcp"
									? t("marketplace:install.titleMcp", { name: item.name })
									: t("marketplace:install.titleMode", { name: item.name })}
					</DialogTitle>
					<DialogDescription>
						{installationComplete ? (
							t("marketplace:install.successDescription")
						) : item.type === "mcp" && item.url && isOpenableExternalUrl(item.url) ? (
							<Button
								variant="link"
								className="p-0 h-auto text-primary hover:underline"
								onClick={() => vscode.postMessage({ type: "openExternal", url: item.url })}>
								{t("marketplace:install.moreInfoMcp", { name: item.name })}
							</Button>
						) : item.type === "skill" && item.repoUrl && isOpenableExternalUrl(item.repoUrl) ? (
							<Button
								variant="link"
								className="p-0 h-auto text-primary hover:underline"
								onClick={() => vscode.postMessage({ type: "openExternal", url: item.repoUrl })}>
								{t("marketplace:install.moreInfoSkill", { repo: item.sourceRepo || item.repoUrl })}
							</Button>
						) : null}
					</DialogDescription>
				</DialogHeader>

				{installationComplete ? (
					// Post-installation options
					<div className="space-y-4 py-2">
						<div className="text-center space-y-4">
							<div className="text-[var(--status-done)] text-lg">
								✓ {t("marketplace:install.installed")}
							</div>
							<p className="text-sm text-muted-foreground">
								{item.type === "skill"
									? t("marketplace:install.whatNextSkill")
									: item.type === "mcp"
										? t("marketplace:install.whatNextMcp")
										: t("marketplace:install.whatNextMode")}
							</p>
						</div>
					</div>
				) : (
					// Installation configuration
					<div className="space-y-4 py-2">
						{item.type === "mcp" && item.requiresPaidService && (
							<div className="flex items-center gap-2 text-xs rounded-control border border-[var(--vscode-charts-yellow,#d97706)]/40 bg-[var(--vscode-charts-yellow,#d97706)]/10 text-[var(--vscode-charts-yellow,#d97706)] px-2.5 py-2">
								<span className="font-semibold shrink-0">$</span>
								<span>{t("marketplace:items.card.paidServiceTooltip")}</span>
							</div>
						)}
						{/* Installation Scope */}
						<div className="space-y-2">
							<div className="text-base font-semibold">{t("marketplace:install.scope")}</div>
							<div className="space-y-2">
								<label className="flex items-center space-x-2">
									<input
										type="radio"
										name="scope"
										value="project"
										checked={effectiveScope === "project"}
										onChange={() => setScope("project")}
										disabled={!hasWorkspace}
									/>
									<span className={!hasWorkspace ? "text-vscode-descriptionForeground" : ""}>
										{t("marketplace:install.project")}
									</span>
								</label>
								<label className="flex items-center space-x-2">
									<input
										type="radio"
										name="scope"
										value="global"
										checked={effectiveScope === "global"}
										onChange={() => setScope("global")}
									/>
									<span>{t("marketplace:install.global")}</span>
								</label>
							</div>
						</div>

						{/* Installation Method (if multiple) */}
						{hasMultipleMethods && (
							<div className="space-y-2">
								<div className="text-base font-semibold">{t("marketplace:install.method")}</div>
								<Select value={String(selectedMethodIndex)} onValueChange={handleMethodChange}>
									<SelectTrigger>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{methodNames.map((name, index) => (
											<SelectItem key={index} value={String(index)}>
												{name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}

						{/* Prerequisites */}
						{effectivePrerequisites.length > 0 && (
							<div className="space-y-2">
								<div className="text-base font-semibold">{t("marketplace:install.prerequisites")}</div>
								<ul className="list-disc list-inside space-y-1 text-sm">
									{effectivePrerequisites.map((prereq, index) => (
										<li key={index} className="text-muted-foreground">
											{prereq}
										</li>
									))}
								</ul>
							</div>
						)}

						{/* Parameters */}
						{effectiveParameters.length > 0 && (
							<div className="space-y-3">
								<div className="space-y-1">
									<div className="text-base font-semibold">
										{t("marketplace:install.configuration")}
									</div>
									<div className="text-sm text-muted-foreground">
										{t("marketplace:install.configurationDescription")}
									</div>
								</div>
								{effectiveParameters.map((param) => {
									const paramId = `marketplace-param-${item.id}-${param.key}`
									return (
										<div key={param.key} className="space-y-1">
											<label htmlFor={paramId} className="text-sm">
												{param.name}
												{param.optional ? " (optional)" : ""}
											</label>
											<Input
												id={paramId}
												type="text"
												placeholder={param.placeholder}
												value={parameterValues[param.key] || ""}
												onChange={(e) =>
													setParameterValues((prev) => ({
														...prev,
														[param.key]: e.target.value,
													}))
												}
											/>
										</div>
									)
								})}
							</div>
						)}
						{/* Validation Error */}
						{validationError && (
							<div className="text-sm text-[var(--status-failed)] bg-[var(--status-failed)]/10 border border-[var(--status-failed)]/20 rounded-control p-2">
								{validationError}
							</div>
						)}
					</div>
				)}

				<DialogFooter>
					{installationComplete ? (
						<>
							<Button variant="outline" onClick={onClose}>
								{t("marketplace:install.done")}
							</Button>
							<Button
								onClick={() =>
									handlePostInstallAction(
										item.type === "skill" ? "skills" : item.type === "mcp" ? "mcp" : "modes",
									)
								}>
								{item.type === "skill"
									? t("marketplace:install.goToSkills")
									: item.type === "mcp"
										? t("marketplace:install.goToMcp")
										: t("marketplace:install.goToModes")}
							</Button>
						</>
					) : (
						<>
							<Button variant="outline" onClick={onClose}>
								{t("common:answers.cancel")}
							</Button>
							<Button onClick={handleInstall} disabled={isInstalling}>
								{t("marketplace:install.button")}
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
