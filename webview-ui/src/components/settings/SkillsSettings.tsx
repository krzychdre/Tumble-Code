import { Trans } from "react-i18next"
import React, { useState, useEffect, useMemo, useCallback } from "react"
import { Plus, Globe, Folder, Edit, Trash2, Settings } from "lucide-react"

import type { SkillMetadata } from "@tumble-code/types"

import { useAppTranslation } from "@/i18n/TranslationContext"
import { useExtensionSelector } from "@/context/ExtensionStateContext"
import { useModeSelection } from "@/hooks/useModeSelection"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Button,
	LabeledCheckbox,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	StandardTooltip,
} from "@/components/ui"
import { vscode } from "@/utils/vscode"
import { cn } from "@/lib/utils"

import { SectionHeader } from "./SectionHeader"
import { SettingsCard, settingDescription } from "./SettingsCard"
import { CreateSkillDialog } from "./CreateSkillDialog"

export const SkillsSettings: React.FC = () => {
	const { t } = useAppTranslation()
	const cwd = useExtensionSelector((s) => s.cwd)
	const skills = useExtensionSelector((s) => s.skills)
	const customModes = useExtensionSelector((s) => s.customModes)

	const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
	const [skillToDelete, setSkillToDelete] = useState<SkillMetadata | null>(null)
	const [createDialogOpen, setCreateDialogOpen] = useState(false)

	// Mode selection modal state
	const [modeDialogOpen, setModeDialogOpen] = useState(false)
	const [skillToEditModes, setSkillToEditModes] = useState<SkillMetadata | null>(null)
	const {
		availableModes,
		selectedModes,
		isAnyMode,
		modeSlugs,
		toggleAnyMode,
		toggleMode,
		reset: resetModes,
	} = useModeSelection(customModes)

	// Check if we're in a workspace/project
	const hasWorkspace = Boolean(cwd)

	const handleRefresh = useCallback(() => {
		vscode.postMessage({ type: "requestSkills" })
	}, [])

	// Request skills when component mounts
	useEffect(() => {
		handleRefresh()
	}, [handleRefresh])

	const handleDeleteClick = useCallback((skill: SkillMetadata) => {
		setSkillToDelete(skill)
		setDeleteDialogOpen(true)
	}, [])

	const handleDeleteConfirm = useCallback(() => {
		if (skillToDelete) {
			vscode.postMessage({
				type: "deleteSkill",
				skillName: skillToDelete.name,
				source: skillToDelete.source,
				skillModeSlugs: skillToDelete.modeSlugs,
			})
			setDeleteDialogOpen(false)
			setSkillToDelete(null)
		}
	}, [skillToDelete])

	const handleDeleteCancel = useCallback(() => {
		setDeleteDialogOpen(false)
		setSkillToDelete(null)
	}, [])

	const handleEditClick = useCallback((skill: SkillMetadata) => {
		vscode.postMessage({
			type: "openSkillFile",
			skillName: skill.name,
			source: skill.source,
			skillModeSlugs: skill.modeSlugs,
		})
	}, [])

	// Open mode selection modal
	const handleOpenModeDialog = useCallback(
		(skill: SkillMetadata) => {
			setSkillToEditModes(skill)
			resetModes(skill.modeSlugs)
			setModeDialogOpen(true)
		},
		[resetModes],
	)

	// Save mode changes
	const handleSaveModes = useCallback(() => {
		if (skillToEditModes) {
			vscode.postMessage({
				type: "updateSkillModes",
				skillName: skillToEditModes.name,
				source: skillToEditModes.source,
				newSkillModeSlugs: modeSlugs,
			})
			setModeDialogOpen(false)
			setSkillToEditModes(null)
		}
	}, [skillToEditModes, modeSlugs])

	const handleCloseModeDialog = useCallback(() => {
		setModeDialogOpen(false)
		setSkillToEditModes(null)
	}, [])

	// No-op callback - the backend sends updated skills list via ExtensionStateContext
	const handleSkillCreated = useCallback(() => {}, [])

	// Group skills by source
	const projectSkills = useMemo(() => skills.filter((skill) => skill.source === "project"), [skills])
	const globalSkills = useMemo(() => skills.filter((skill) => skill.source === "global"), [skills])

	// Render a single skill item
	const renderSkillItem = useCallback(
		(skill: SkillMetadata) => {
			return (
				<div key={`${skill.source}-${skill.name}-${skill.modeSlugs?.join(",") || "any"}`} className="min-w-0">
					<div className="flex items-start justify-between gap-2 flex-col min-[400px]:flex-row overflow-hidden">
						<div className="flex-1 min-w-0">
							{/* Skill name */}
							<div className="flex items-center gap-2 overflow-hidden">
								<span className="font-medium truncate">{skill.name}</span>
							</div>
							{/* Skill description */}
							{skill.description && (
								<div className={cn(settingDescription, "line-clamp-3")}>{skill.description}</div>
							)}
						</div>

						{/* Actions */}
						<div className="flex items-center gap-1 flex-shrink-0">
							{/* Mode settings button (gear icon) */}
							<StandardTooltip content={t("settings:skills.configureModes")}>
								<Button
									aria-label={t("settings:skills.configureModes")}
									variant="ghost"
									size="icon"
									onClick={() => handleOpenModeDialog(skill)}>
									<Settings className="size-4" />
								</Button>
							</StandardTooltip>

							<StandardTooltip content={t("settings:skills.editSkill")}>
								<Button
									aria-label={t("settings:skills.editSkill")}
									variant="ghost"
									size="icon"
									onClick={() => handleEditClick(skill)}>
									<Edit />
								</Button>
							</StandardTooltip>

							<StandardTooltip content={t("settings:skills.deleteSkill")}>
								<Button
									aria-label={t("settings:skills.deleteSkill")}
									variant="ghost"
									size="icon"
									onClick={() => handleDeleteClick(skill)}>
									<Trash2 className="text-destructive" />
								</Button>
							</StandardTooltip>
						</div>
					</div>
				</div>
			)
		},
		[t, handleOpenModeDialog, handleEditClick, handleDeleteClick],
	)

	return (
		<div className="flex flex-col h-full overflow-hidden">
			{/* Fixed Header */}
			<div className="flex-shrink-0">
				<SectionHeader>{t("settings:sections.skills")}</SectionHeader>
				<div className="flex flex-col gap-row px-5 py-row">
					<p className="text-vscode-descriptionForeground text-sm m-0">{t("settings:skills.description")}</p>

					{/* Add Skill button */}
					<Button variant="secondary" onClick={() => setCreateDialogOpen(true)}>
						<Plus />
						{t("settings:skills.addSkill")}
					</Button>
				</div>
			</div>

			{/* Scrollable List Area */}
			<div className="flex-1 overflow-y-auto px-5 pt-section pb-page min-h-0">
				<div className="flex flex-col gap-section">
					{/* Project Skills Section - Only show if in a workspace */}
					{hasWorkspace && (
						<SettingsCard
							title={
								<span className="flex items-center gap-1.5">
									<Folder className="size-3.5 shrink-0" aria-hidden="true" />
									{t("settings:skills.workspaceSkills")}
								</span>
							}>
							{projectSkills.length > 0 ? (
								projectSkills.map(renderSkillItem)
							) : (
								<div className="text-sm text-vscode-descriptionForeground cursor-default">
									{t("settings:skills.noWorkspaceSkills")}
								</div>
							)}
						</SettingsCard>
					)}

					{/* Global Skills Section */}
					<SettingsCard
						title={
							<span className="flex items-center gap-1.5">
								<Globe className="size-3.5 shrink-0" aria-hidden="true" />
								{t("settings:skills.globalSkills")}
							</span>
						}>
						{globalSkills.length > 0 ? (
							globalSkills.map(renderSkillItem)
						) : (
							<div className="text-sm text-vscode-descriptionForeground cursor-default">
								{t("settings:skills.noGlobalSkills")}
							</div>
						)}
					</SettingsCard>
				</div>
			</div>

			{/* Fixed Footer */}
			<div className="px-5 py-1.5 text-sm border-t border-frame text-vscode-descriptionForeground">
				<Trans
					i18nKey="settings:skills.footer"
					components={{
						MarketplaceLink: (
							<span
								onClick={() => {
									window.postMessage(
										{
											type: "action",
											action: "marketplaceButtonClicked",
											values: { marketplaceTab: "skill" },
										},
										"*",
									)
								}}
								className="text-vscode-textLink-foreground hover:underline cursor-pointer"
							/>
						),
					}}
				/>
			</div>

			{/* Delete Confirmation Dialog */}
			<AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>{t("settings:skills.deleteDialog.title")}</AlertDialogTitle>
						<AlertDialogDescription>
							{t("settings:skills.deleteDialog.description", { name: skillToDelete?.name })}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel onClick={handleDeleteCancel}>
							{t("settings:skills.deleteDialog.cancel")}
						</AlertDialogCancel>
						<AlertDialogAction onClick={handleDeleteConfirm}>
							{t("settings:skills.deleteDialog.confirm")}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>

			{/* Create Skill Dialog */}
			<CreateSkillDialog
				open={createDialogOpen}
				onOpenChange={setCreateDialogOpen}
				onSkillCreated={handleSkillCreated}
				hasWorkspace={hasWorkspace}
			/>

			{/* Mode Selection Dialog */}
			<Dialog open={modeDialogOpen} onOpenChange={setModeDialogOpen}>
				<DialogContent className="max-w-md">
					<DialogHeader>
						<DialogTitle>{t("settings:skills.modeDialog.title")}</DialogTitle>
						<DialogDescription></DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-1">
						{/* Intro text */}
						<p className="text-vscode-descriptionForeground">{t("settings:skills.modeDialog.intro")}</p>

						{/* Any mode option */}
						<div className="flex items-center gap-3 px-1 rounded-control hover:bg-surface-hover">
							<LabeledCheckbox
								id="mode-any"
								checked={isAnyMode}
								onCheckedChange={(checked) => toggleAnyMode(checked === true)}
							/>
							<label htmlFor="mode-any" className="flex-1 cursor-pointer font-medium">
								{t("settings:skills.modeDialog.anyMode")}
							</label>
						</div>

						{/* Separator */}
						<div className="h-px bg-frame" />

						{/* Individual mode checkboxes */}
						<div className="flex flex-col max-h-60 overflow-y-auto">
							{availableModes.map((mode) => (
								<div
									key={mode.slug}
									className="flex items-center gap-3 p-1 rounded-control hover:bg-surface-hover">
									<LabeledCheckbox
										id={`mode-${mode.slug}`}
										checked={selectedModes.includes(mode.slug)}
										onCheckedChange={(checked) => toggleMode(mode.slug, checked === true)}
									/>
									<label htmlFor={`mode-${mode.slug}`} className="flex-1 cursor-pointer">
										{mode.name}
									</label>
								</div>
							))}
						</div>
					</div>

					<DialogFooter>
						<Button variant="secondary" onClick={handleCloseModeDialog}>
							{t("settings:skills.modeDialog.cancel")}
						</Button>
						<Button onClick={handleSaveModes}>{t("settings:skills.modeDialog.save")}</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	)
}
