import * as React from "react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { MarketplaceFilterBar } from "./components/MarketplaceFilterBar"
import { MarketplaceItemCard } from "./components/MarketplaceItemCard"
import { filterItems, MarketplaceViewStateManager } from "./MarketplaceViewStateManager"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { useStateManager } from "./useStateManager"
import { useExtensionSelector } from "@/context/ExtensionStateContext"

const PAGE_SIZE = 40

export interface MarketplaceListViewProps {
	stateManager: MarketplaceViewStateManager
	allTags: string[]
	filteredTags: string[]
	filterByType?: "skill" | "mcp" | "mode"
}

export function MarketplaceListView({ stateManager, allTags, filteredTags, filterByType }: MarketplaceListViewProps) {
	const [state, manager] = useStateManager(stateManager)
	const { t } = useAppTranslation()
	const marketplaceInstalledMetadata = useExtensionSelector((s) => s.marketplaceInstalledMetadata)
	const cloudUserInfo = useExtensionSelector((s) => s.cloudUserInfo)
	const filterKey = `${filterByType ?? ""}|${state.filters.search}|${state.filters.installed}|${state.filters.tags.join(",")}`
	const [pagination, setPagination] = React.useState({ key: filterKey, count: PAGE_SIZE })
	const visibleCount = pagination.key === filterKey ? pagination.count : PAGE_SIZE

	// NOTE: installed metadata is already synchronized into the state manager via handleMessage("state"/"marketplaceData")
	// in MarketplaceViewStateManager; avoid dispatching UPDATE_FILTERS here to prevent render loops.

	const displayItems = React.useMemo(
		() => filterItems(state.allItems, state.filters, state.installedMetadata),
		[state.allItems, state.filters, state.installedMetadata],
	)
	const displayOrganizationMcps = React.useMemo(
		() => filterItems(state.organizationMcps, state.filters, state.installedMetadata),
		[state.organizationMcps, state.filters, state.installedMetadata],
	)

	// Filter items by type if specified
	const items = filterByType ? displayItems.filter((item) => item.type === filterByType) : displayItems
	const visibleItems = items.slice(0, visibleCount)
	const hasMore = items.length > visibleCount
	const orgMcps = filterByType === "mcp" ? displayOrganizationMcps : []

	const isEmpty = items.length === 0 && orgMcps.length === 0

	return (
		<>
			<MarketplaceFilterBar
				filters={state.filters}
				allTags={allTags}
				filteredTags={filteredTags}
				filterByType={filterByType}
				onUpdateFilters={(filters) =>
					manager.transition({
						type: "UPDATE_FILTERS",
						payload: { filters },
					})
				}
			/>

			{state.isFetching && isEmpty && (
				<div className="flex flex-col items-center justify-center h-64 text-vscode-descriptionForeground animate-fade-in">
					<Spinner className="mb-4" />
					<p>{t("marketplace:items.refresh.refreshing")}</p>
					<p className="text-sm mt-2 animate-pulse-soft">{t("marketplace:items.refresh.mayTakeMoment")}</p>
				</div>
			)}

			{!state.isFetching && isEmpty && (
				<div className="flex flex-col items-center justify-center h-64 text-vscode-descriptionForeground animate-fade-in">
					<span className="codicon codicon-inbox text-4xl mb-4 opacity-70" aria-hidden="true"></span>
					<p className="font-medium">{t("marketplace:items.empty.noItems")}</p>
					<p className="text-sm mt-2">{t("marketplace:items.empty.adjustFilters")}</p>
					<Button
						onClick={() =>
							manager.transition({
								type: "UPDATE_FILTERS",
								payload: { filters: { search: "", type: "", tags: [], installed: "all" } },
							})
						}
						variant="secondary"
						className="mt-4">
						<span className="codicon codicon-clear-all mr-2" aria-hidden="true"></span>
						{t("marketplace:items.empty.clearAllFilters")}
					</Button>
				</div>
			)}

			{!state.isFetching && !isEmpty && (
				<div className="pb-3">
					{orgMcps.length > 0 && (
						<div className="mb-6">
							<div className="flex items-center gap-2 mb-3 px-1">
								<span className="codicon codicon-organization text-lg" aria-hidden="true"></span>
								<h3 className="text-sm font-semibold text-vscode-foreground">
									{t("marketplace:sections.organizationMcps", {
										organization: cloudUserInfo?.organizationName,
									})}
								</h3>
								<div className="flex-1 h-px bg-frame"></div>
							</div>
							<div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-3">
								{orgMcps.map((item) => (
									<MarketplaceItemCard
										key={`org-${item.id}`}
										item={item}
										filters={state.filters}
										setFilters={(filters) =>
											manager.transition({
												type: "UPDATE_FILTERS",
												payload: { filters },
											})
										}
										installed={{
											project: marketplaceInstalledMetadata?.project?.[item.id],
											global: marketplaceInstalledMetadata?.global?.[item.id],
										}}
									/>
								))}
							</div>
						</div>
					)}

					{items.length > 0 && (
						<div>
							{orgMcps.length > 0 && (
								<div className="flex items-center gap-2 mb-3 px-1">
									<span className="codicon codicon-globe text-lg" aria-hidden="true"></span>
									<h3 className="text-sm font-semibold text-vscode-foreground">
										{t("marketplace:sections.marketplace")}
									</h3>
									<div className="flex-1 h-px bg-frame"></div>
								</div>
							)}
							<div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-3">
								{visibleItems.map((item) => (
									<MarketplaceItemCard
										key={item.id}
										item={item}
										filters={state.filters}
										setFilters={(filters) =>
											manager.transition({
												type: "UPDATE_FILTERS",
												payload: { filters },
											})
										}
										installed={{
											project: marketplaceInstalledMetadata?.project?.[item.id],
											global: marketplaceInstalledMetadata?.global?.[item.id],
										}}
									/>
								))}
							</div>
							{hasMore && (
								<div className="mt-4 flex flex-col items-center gap-2">
									<div className="text-xs text-vscode-descriptionForeground">
										{t("marketplace:items.showing", {
											shown: visibleItems.length,
											total: items.length,
										})}
									</div>
									<Button
										variant="secondary"
										size="sm"
										onClick={() =>
											setPagination({ key: filterKey, count: visibleCount + PAGE_SIZE })
										}>
										{t("marketplace:items.showMore")}
									</Button>
								</div>
							)}
						</div>
					)}
				</div>
			)}
		</>
	)
}
