import React, { useMemo, useState, useEffect } from "react"
import type { MarketplaceItem, ExtensionMessage } from "@tumble-code/types"
import { vscode } from "@/utils/vscode"
import { ViewState } from "../MarketplaceViewStateManager"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { isOpenableExternalUrl } from "@tumble-code/core/browser"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { StandardTooltip } from "@/components/ui"
import { MarketplaceInstallModal } from "./MarketplaceInstallModal"
import { useExtensionSelector } from "@/context/ExtensionStateContext"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui"
import { onExtensionMessage } from "@src/utils/extensionBus"

interface ItemInstalledMetadata {
	type: string
}

interface MarketplaceItemCardProps {
	item: MarketplaceItem
	filters: ViewState["filters"]
	setFilters: (filters: Partial<ViewState["filters"]>) => void
	installed: {
		project: ItemInstalledMetadata | undefined
		global: ItemInstalledMetadata | undefined
	}
}

export const MarketplaceItemCard: React.FC<MarketplaceItemCardProps> = ({ item, filters, setFilters, installed }) => {
	const { t } = useAppTranslation()
	const cwd = useExtensionSelector((s) => s.cwd)
	const [showInstallModal, setShowInstallModal] = useState(false)
	const [showRemoveConfirm, setShowRemoveConfirm] = useState(false)
	const [removeTarget, setRemoveTarget] = useState<"project" | "global">("project")
	const [removeError, setRemoveError] = useState<string | null>(null)

	// Listen for removal result messages
	useEffect(() => {
		const handleMessage = (message: ExtensionMessage) => {
			if (message.type === "marketplaceRemoveResult" && message.slug === item.id) {
				if (message.success) {
					// Removal succeeded - refresh marketplace data
					vscode.postMessage({
						type: "fetchMarketplaceData",
					})
				} else {
					// Removal failed - show error message to user
					setRemoveError(message.error || t("marketplace:items.unknownError"))
				}
			}
		}

		return onExtensionMessage("marketplaceRemoveResult", handleMessage)
	}, [item.id, t])

	const typeLabel = useMemo(() => {
		const labels: Partial<Record<MarketplaceItem["type"], string>> = {
			skill: t("marketplace:filters.type.skill"),
			mode: t("marketplace:filters.type.mode"),
			mcp: t("marketplace:filters.type.mcpServer"),
		}
		return labels[item.type] ?? "N/A"
	}, [item.type, t])

	// Determine installation status
	const isInstalledGlobally = !!installed.global
	const isInstalledInProject = !!installed.project
	const isInstalled = isInstalledGlobally || isInstalledInProject

	const handleInstallClick = () => {
		// Show modal for all item types (MCP and modes)
		setShowInstallModal(true)
	}

	return (
		<>
			<div className="border border-frame rounded-control cursor-default p-3 transition-colors bg-surface hover:bg-surface-hover hover:border-frame-hover">
				<div className="flex gap-2 items-start justify-between">
					<div className="flex gap-2 items-start">
						<div>
							<h3 className="flex items-center gap-1.5 text-base font-semibold text-vscode-foreground mt-0 mb-1 leading-none">
								{item.type === "mcp" && item.url && isOpenableExternalUrl(item.url) ? (
									<Button
										variant="link"
										className="p-0 h-auto text-base font-semibold text-vscode-foreground hover:underline"
										onClick={() => vscode.postMessage({ type: "openExternal", url: item.url })}>
										{item.name}
									</Button>
								) : item.type === "skill" && item.repoUrl && isOpenableExternalUrl(item.repoUrl) ? (
									<Button
										variant="link"
										className="p-0 h-auto text-base font-semibold text-vscode-foreground hover:underline"
										onClick={() => vscode.postMessage({ type: "openExternal", url: item.repoUrl })}>
										{item.name}
									</Button>
								) : (
									item.name
								)}
								{item.type === "mcp" && item.requiresPaidService && (
									<StandardTooltip content={t("marketplace:items.card.paidServiceTooltip")}>
										<span
											aria-label={t("marketplace:items.card.paidServiceTooltip")}
											className="inline-flex items-center justify-center text-xs font-semibold px-1.5 h-[18px] rounded-control border border-[var(--vscode-charts-yellow,#d97706)]/50 text-[var(--vscode-charts-yellow,#d97706)] shrink-0">
											$
										</span>
									</StandardTooltip>
								)}
							</h3>
							<AuthorInfo item={item} typeLabel={typeLabel} />
						</div>
					</div>
					<div className="flex items-center gap-1">
						{isInstalled ? (
							/* Single Remove button when installed */
							<StandardTooltip
								content={
									isInstalledInProject
										? t("marketplace:items.card.removeProjectTooltip")
										: t("marketplace:items.card.removeGlobalTooltip")
								}>
								<Button
									size="sm"
									variant="secondary"
									className="text-xs h-[22px] py-0 px-2"
									onClick={() => {
										// Determine which installation to remove (prefer project over global)
										const target = isInstalledInProject ? "project" : "global"
										setRemoveTarget(target)
										setShowRemoveConfirm(true)
									}}>
									{t("marketplace:items.card.remove")}
								</Button>
							</StandardTooltip>
						) : (
							/* Single Install button when not installed */
							<Button
								size="sm"
								variant="primary"
								className="text-xs h-[22px] py-0 px-2"
								onClick={handleInstallClick}>
								{t("marketplace:items.card.install")}
							</Button>
						)}

						{/* Error message display */}
						{removeError && (
							<div className="text-vscode-errorForeground text-sm mt-2">
								{t("marketplace:items.removeFailed", { error: removeError })}
							</div>
						)}
					</div>
				</div>

				<p className="my-2 text-vscode-foreground">{item.description}</p>

				{/* Installation status badges and tags in the same row */}
				{(isInstalled || (item.tags && item.tags.length > 0)) && (
					<div className="relative flex flex-wrap gap-1 my-2">
						{/* Installation status badge on the left */}
						{isInstalled && (
							<span className="text-xs px-2 h-[22px] flex items-center text-[var(--status-done)] border border-[var(--status-done)]/45 rounded-control shrink-0">
								{t("marketplace:items.card.installed")}
							</span>
						)}

						{/* Tags on the right */}
						{item.tags &&
							item.tags.length > 0 &&
							item.tags.map((tag) => (
								<StandardTooltip
									key={tag}
									content={
										filters.tags.includes(tag)
											? t("marketplace:filters.tags.clear", { count: tag })
											: t("marketplace:filters.tags.clickToFilter")
									}>
									<Button
										size="sm"
										variant="secondary"
										className={cn(
											"capitalize text-xs px-2 h-[22px] bg-transparent border border-input-frame rounded-control text-vscode-descriptionForeground",
											"hover:bg-surface-hover hover:text-vscode-foreground",
											{
												"border-vscode-focusBorder text-vscode-foreground":
													filters.tags.includes(tag),
											},
										)}
										onClick={() => {
											const newTags = filters.tags.includes(tag)
												? filters.tags.filter((t: string) => t !== tag)
												: [...filters.tags, tag]
											setFilters({ tags: newTags })
										}}>
										{tag}
									</Button>
								</StandardTooltip>
							))}
					</div>
				)}
			</div>

			{/* Installation Modal - Outside the clickable card */}
			<MarketplaceInstallModal
				item={item}
				isOpen={showInstallModal}
				onClose={() => setShowInstallModal(false)}
				hasWorkspace={!!cwd}
			/>

			{/* Remove Confirmation Dialog */}
			<AlertDialog open={showRemoveConfirm} onOpenChange={setShowRemoveConfirm}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{item.type === "skill"
								? t("marketplace:removeConfirm.skill.title")
								: item.type === "mode"
									? t("marketplace:removeConfirm.mode.title")
									: t("marketplace:removeConfirm.mcp.title")}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{item.type === "skill" ? (
								t("marketplace:removeConfirm.skill.message", { skillName: item.name })
							) : item.type === "mode" ? (
								<>
									{t("marketplace:removeConfirm.mode.message", { modeName: item.name })}
									<div className="mt-2 text-sm">
										{t("marketplace:removeConfirm.mode.rulesWarning")}
									</div>
								</>
							) : (
								t("marketplace:removeConfirm.mcp.message", { mcpName: item.name })
							)}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>{t("marketplace:removeConfirm.cancel")}</AlertDialogCancel>
						<AlertDialogAction
							onClick={() => {
								// Clear any previous error
								setRemoveError(null)

								vscode.postMessage({
									type: "removeInstalledMarketplaceItem",
									mpItem: item,
									mpInstallOptions: { target: removeTarget },
								})

								setShowRemoveConfirm(false)
							}}>
							{t("marketplace:removeConfirm.confirm")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	)
}

interface AuthorInfoProps {
	item: MarketplaceItem
	typeLabel: string
}

const AuthorInfo: React.FC<AuthorInfoProps> = ({ item, typeLabel }) => {
	const { t } = useAppTranslation()

	const handleOpenAuthorUrl = () => {
		if (item.authorUrl && isOpenableExternalUrl(item.authorUrl)) {
			vscode.postMessage({ type: "openExternal", url: item.authorUrl })
		}
	}

	if (item.author) {
		return (
			<p className="text-sm text-vscode-descriptionForeground my-0">
				{typeLabel}{" "}
				{item.authorUrl && isOpenableExternalUrl(item.authorUrl) ? (
					<Button
						variant="link"
						className="p-0 h-auto text-sm text-vscode-textLink hover:underline"
						onClick={handleOpenAuthorUrl}>
						{t("marketplace:items.card.by", { author: item.author })}
					</Button>
				) : (
					t("marketplace:items.card.by", { author: item.author })
				)}
			</p>
		)
	}
	return null
}
