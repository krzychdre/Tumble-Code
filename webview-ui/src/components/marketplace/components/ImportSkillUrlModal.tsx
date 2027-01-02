import React, { useEffect, useMemo, useState } from "react"
import type { DiscoveredSkillPreview, ExtensionMessage } from "@tumble-code/types"

import { vscode } from "@/utils/vscode"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { onExtensionMessage } from "@src/utils/extensionBus"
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
import { LabeledCheckbox } from "@/components/ui"
import { Spinner } from "@/components/ui/spinner"

interface ImportSkillUrlModalProps {
	isOpen: boolean
	onClose: () => void
	hasWorkspace: boolean
}

export const ImportSkillUrlModal: React.FC<ImportSkillUrlModalProps> = ({ isOpen, onClose, hasWorkspace }) => {
	const { t } = useAppTranslation()
	const [url, setUrl] = useState("")
	const [scope, setScope] = useState<"project" | "global">(hasWorkspace ? "project" : "global")
	const effectiveScope: "project" | "global" = hasWorkspace ? scope : "global"
	const [isLoadingPreview, setIsLoadingPreview] = useState(false)
	const [isInstalling, setIsInstalling] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const [previewRepoUrl, setPreviewRepoUrl] = useState<string | null>(null)
	const [discovered, setDiscovered] = useState<DiscoveredSkillPreview[]>([])
	const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set())
	const [filterText, setFilterText] = useState("")
	const [installSummary, setInstallSummary] = useState<{ installed: string[]; failed: string[] } | null>(null)

	// Reset transient state when reopening the modal
	const [prevIsOpen, setPrevIsOpen] = useState(isOpen)
	if (isOpen !== prevIsOpen) {
		setPrevIsOpen(isOpen)
		if (isOpen) {
			setIsLoadingPreview(false)
			setIsInstalling(false)
			setError(null)
			setInstallSummary(null)
		}
	}

	useEffect(() => {
		if (!isOpen) return

		const offPreview = onExtensionMessage("skillSourcePreview", (msg: ExtensionMessage) => {
			setIsLoadingPreview(false)
			const preview = msg.skillSourcePreview
			if (!preview) return
			if (preview.error) {
				setError(preview.error)
				setDiscovered([])
				setSelectedPaths(new Set())
				setPreviewRepoUrl(null)
				return
			}
			setError(null)
			setPreviewRepoUrl(preview.repoUrl)
			setDiscovered(preview.skills)
			setSelectedPaths(preview.skills.length === 1 ? new Set([preview.skills[0].skillPath]) : new Set())
		})

		const offImport = onExtensionMessage("skillImportResult", (msg: ExtensionMessage) => {
			setIsInstalling(false)
			const res = msg.skillImportResult
			if (!res) return
			if (!res.success && (!res.installed || res.installed.length === 0)) {
				setError(res.error || "Failed to import skills")
				return
			}
			setError(null)
			setInstallSummary({
				installed: res.installed ?? [],
				failed: (res.failed ?? []).map((f) => `${f.name}: ${f.error}`),
			})
		})

		return () => {
			offPreview()
			offImport()
		}
	}, [isOpen])

	const filtered = useMemo(() => {
		const tokens = filterText.toLowerCase().split(/\s+/).filter(Boolean)
		if (tokens.length === 0) return discovered
		return discovered.filter((skill) => {
			const text = `${skill.id} ${skill.name} ${skill.description} ${(skill.tags || []).join(" ")}`.toLowerCase()
			return tokens.every((tok) => text.includes(tok))
		})
	}, [discovered, filterText])

	const handlePreview = () => {
		const trimmed = url.trim()
		if (!trimmed) return
		setError(null)
		setInstallSummary(null)
		setIsLoadingPreview(true)
		vscode.postMessage({
			type: "previewSkillSource",
			skillSourceUrl: trimmed,
		})
	}

	const togglePath = (skillPath: string) => {
		setSelectedPaths((prev) => {
			const next = new Set(prev)
			if (next.has(skillPath)) next.delete(skillPath)
			else next.add(skillPath)
			return next
		})
	}

	const toggleAllFiltered = () => {
		const allSelected = filtered.length > 0 && filtered.every((s) => selectedPaths.has(s.skillPath))
		setSelectedPaths((prev) => {
			const next = new Set(prev)
			for (const s of filtered) {
				if (allSelected) next.delete(s.skillPath)
				else next.add(s.skillPath)
			}
			return next
		})
	}

	const handleInstall = () => {
		if (!previewRepoUrl || selectedPaths.size === 0) return
		setError(null)
		setIsInstalling(true)
		vscode.postMessage({
			type: "importSkillsFromUrl",
			skillSourceUrl: previewRepoUrl,
			skillPaths: Array.from(selectedPaths),
			skillImportTarget: effectiveScope,
		})
	}

	const resetAndClose = () => {
		setIsLoadingPreview(false)
		setIsInstalling(false)
		setInstallSummary(null)
		setError(null)
		onClose()
	}

	const allFilteredSelected = filtered.length > 0 && filtered.every((s) => selectedPaths.has(s.skillPath))

	return (
		<Dialog open={isOpen} onOpenChange={resetAndClose}>
			<DialogContent className="sm:max-w-[560px]">
				<DialogHeader>
					<DialogTitle>{t("marketplace:importUrl.title")}</DialogTitle>
					<DialogDescription>{t("marketplace:importUrl.description")}</DialogDescription>
				</DialogHeader>

				{installSummary ? (
					<div className="space-y-3 py-2 text-sm">
						<div className="text-[var(--status-done)] font-medium">
							{t("marketplace:importUrl.success", { count: installSummary.installed.length })}
						</div>
						{installSummary.installed.length > 0 && (
							<div className="text-xs text-vscode-descriptionForeground break-words">
								{installSummary.installed.join(", ")}
							</div>
						)}
						{installSummary.failed.length > 0 && (
							<div className="text-xs text-[var(--status-failed)]">
								{installSummary.failed.join("; ")}
							</div>
						)}
					</div>
				) : (
					<div className="space-y-3 py-2">
						<div className="flex gap-2">
							<Input
								type="text"
								placeholder={t("marketplace:importUrl.placeholder")}
								value={url}
								onChange={(e) => setUrl(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") handlePreview()
								}}
							/>
							<Button
								variant="secondary"
								onClick={handlePreview}
								disabled={isLoadingPreview || !url.trim()}>
								{isLoadingPreview ? (
									<Spinner className="w-4 h-4" />
								) : (
									t("marketplace:importUrl.preview")
								)}
							</Button>
						</div>

						<div className="flex items-center gap-4 text-sm">
							<span className="font-medium">{t("marketplace:install.scope")}:</span>
							<label className="flex items-center gap-1.5">
								<input
									type="radio"
									name="import-scope"
									value="project"
									checked={effectiveScope === "project"}
									onChange={() => setScope("project")}
									disabled={!hasWorkspace}
								/>
								<span className={!hasWorkspace ? "text-vscode-descriptionForeground" : ""}>
									{t("marketplace:install.project")}
								</span>
							</label>
							<label className="flex items-center gap-1.5">
								<input
									type="radio"
									name="import-scope"
									value="global"
									checked={effectiveScope === "global"}
									onChange={() => setScope("global")}
								/>
								<span>{t("marketplace:install.global")}</span>
							</label>
						</div>

						{discovered.length > 0 && (
							<div className="space-y-2">
								<div className="flex items-center gap-2">
									<Input
										type="text"
										placeholder={t("marketplace:importUrl.filterPlaceholder")}
										value={filterText}
										onChange={(e) => setFilterText(e.target.value)}
									/>
									<Button variant="outline" size="sm" onClick={toggleAllFiltered}>
										{allFilteredSelected
											? t("marketplace:importUrl.clearAll")
											: t("marketplace:importUrl.selectAll")}
									</Button>
								</div>
								<div className="max-h-60 overflow-y-auto border border-frame rounded-control divide-y divide-frame">
									{filtered.map((skill, index) => {
										const checkboxId = `import-skill-${index}-${skill.id}`
										return (
											<div
												key={skill.skillPath}
												className="flex items-start gap-2 p-2 hover:bg-surface-hover">
												<LabeledCheckbox
													id={checkboxId}
													checked={selectedPaths.has(skill.skillPath)}
													onCheckedChange={() => togglePath(skill.skillPath)}
												/>
												<label
													htmlFor={checkboxId}
													className="flex-1 min-w-0 cursor-pointer text-sm">
													<div className="font-medium truncate">{skill.name}</div>
													<div className="text-xs text-vscode-descriptionForeground line-clamp-2">
														{skill.description}
													</div>
												</label>
											</div>
										)
									})}
								</div>
							</div>
						)}

						{error && (
							<div className="text-sm text-[var(--status-failed)] bg-[var(--status-failed)]/10 border border-[var(--status-failed)]/20 rounded-control p-2">
								{error}
							</div>
						)}
					</div>
				)}

				<DialogFooter>
					{installSummary ? (
						<Button onClick={resetAndClose}>{t("marketplace:install.done")}</Button>
					) : (
						<>
							<Button variant="outline" onClick={resetAndClose}>
								{t("common:answers.cancel")}
							</Button>
							<Button onClick={handleInstall} disabled={isInstalling || selectedPaths.size === 0}>
								{isInstalling
									? t("marketplace:importUrl.installing")
									: t("marketplace:importUrl.installSelected", { count: selectedPaths.size })}
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	)
}
