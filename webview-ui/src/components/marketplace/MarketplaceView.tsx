import { useEffect, useMemo, useContext, useRef, useState } from "react"
import { Tab, TabContent, TabHeader, TabTitle } from "../common/Tab"
import { MarketplaceViewStateManager } from "./MarketplaceViewStateManager"
import { useStateManager } from "./useStateManager"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { vscode } from "@/utils/vscode"
import { MarketplaceListView } from "./MarketplaceListView"
import { ImportSkillUrlModal } from "./components/ImportSkillUrlModal"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { TooltipProvider } from "@/components/ui/tooltip"
import { ExtensionStateContext } from "@/context/ExtensionStateContext"

/** One tab of the Skills / MCP / Modes strip: description colour until active, a hover fill and the focus ring. */
const tabClass = (active: boolean) =>
	cn(
		"cursor-pointer flex items-center justify-center gap-2 flex-1 h-[26px] text-sm font-medium transition-colors relative z-10 bg-transparent border-0",
		"hover:bg-surface-hover hover:text-vscode-foreground focus-ring",
		active ? "text-vscode-foreground" : "text-vscode-descriptionForeground",
	)

interface MarketplaceViewProps {
	onDone?: () => void
	stateManager: MarketplaceViewStateManager
	targetTab?: "skill" | "mcp" | "mode"
}
export function MarketplaceView({ stateManager, onDone, targetTab }: MarketplaceViewProps) {
	const { t } = useAppTranslation()
	const [state, manager] = useStateManager(stateManager)
	const extensionState = useContext(ExtensionStateContext)
	const organizationSettingsVersion = extensionState?.organizationSettingsVersion ?? -1
	const [showImportModal, setShowImportModal] = useState(false)

	// Fetch once on open when the manager has no items yet.
	useEffect(() => {
		if (manager.getState().allItems.length === 0) {
			vscode.postMessage({ type: "fetchMarketplaceData" })
		}
	}, [manager])

	// Fetch again when the organization settings change.
	const lastOrganizationSettingsVersionRef = useRef(organizationSettingsVersion)
	useEffect(() => {
		if (organizationSettingsVersion !== lastOrganizationSettingsVersionRef.current) {
			lastOrganizationSettingsVersionRef.current = organizationSettingsVersion
			vscode.postMessage({ type: "fetchMarketplaceData" })
		}
	}, [organizationSettingsVersion])

	useEffect(() => {
		if (targetTab && (targetTab === "skill" || targetTab === "mcp" || targetTab === "mode")) {
			manager.transition({ type: "SET_ACTIVE_TAB", payload: { tab: targetTab } })
		}
	}, [targetTab, manager])

	// Memoize available tags for the active tab so categories stay relevant
	const allTags = useMemo(
		() =>
			Array.from(
				new Set(
					state.allItems.filter((item) => item.type === state.activeTab).flatMap((item) => item.tags || []),
				),
			).sort(),
		[state.allItems, state.activeTab],
	)

	return (
		<TooltipProvider delayDuration={300}>
			<Tab>
				<TabHeader className="flex flex-col sticky top-0 z-10 px-3 py-2">
					<div className="flex items-center justify-between gap-2 px-2">
						<TabTitle
							title={t("marketplace:title")}
							backLabel={t("settings:back")}
							onBack={() => onDone?.()}
						/>
						<Button
							size="sm"
							variant="secondary"
							className="text-xs h-[24px] py-0 px-2 shrink-0"
							onClick={() => setShowImportModal(true)}>
							{t("marketplace:importUrl.button")}
						</Button>
					</div>

					<div className="w-full mt-2">
						<div className="flex relative border-b border-frame">
							<div
								className={cn(
									"absolute w-1/3 h-[2px] -bottom-px bg-vscode-focusBorder transition-all duration-300 ease-in-out z-20",
									{
										"left-0": state.activeTab === "skill",
										"left-1/3": state.activeTab === "mcp",
										"left-2/3": state.activeTab === "mode",
									},
								)}
							/>
							<button
								className={tabClass(state.activeTab === "skill")}
								onClick={() =>
									manager.transition({ type: "SET_ACTIVE_TAB", payload: { tab: "skill" } })
								}>
								{t("marketplace:tabs.skills")}
							</button>
							<button
								className={tabClass(state.activeTab === "mcp")}
								onClick={() => manager.transition({ type: "SET_ACTIVE_TAB", payload: { tab: "mcp" } })}>
								MCP
							</button>
							<button
								className={tabClass(state.activeTab === "mode")}
								onClick={() =>
									manager.transition({ type: "SET_ACTIVE_TAB", payload: { tab: "mode" } })
								}>
								Modes
							</button>
						</div>
					</div>
				</TabHeader>

				<TabContent className="p-3 pt-2">
					{state.activeTab === "skill" && (
						<MarketplaceListView
							stateManager={stateManager}
							allTags={allTags}
							filteredTags={allTags}
							filterByType="skill"
						/>
					)}
					{state.activeTab === "mcp" && (
						<MarketplaceListView
							stateManager={stateManager}
							allTags={allTags}
							filteredTags={allTags}
							filterByType="mcp"
						/>
					)}
					{state.activeTab === "mode" && (
						<MarketplaceListView
							stateManager={stateManager}
							allTags={allTags}
							filteredTags={allTags}
							filterByType="mode"
						/>
					)}
				</TabContent>
			</Tab>

			<ImportSkillUrlModal
				isOpen={showImportModal}
				onClose={() => setShowImportModal(false)}
				hasWorkspace={!!extensionState?.cwd}
			/>
		</TooltipProvider>
	)
}
