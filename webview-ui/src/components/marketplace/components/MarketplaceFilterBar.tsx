import * as React from "react"
import { X, ChevronsUpDown } from "lucide-react"

import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { useAppTranslation } from "@/i18n/TranslationContext"

import type { ViewState } from "../MarketplaceViewStateManager"

interface TagFilterPopoverProps {
	filteredTags: string[]
	selectedTags: string[]
	onToggleTag: (tag: string) => void
}

function TagFilterPopover({ filteredTags, selectedTags, onToggleTag }: TagFilterPopoverProps) {
	const { t } = useAppTranslation()
	const [isTagPopoverOpen, setIsTagPopoverOpen] = React.useState(false)
	const [tagSearch, setTagSearch] = React.useState("")

	const triggerLabel =
		selectedTags.length > 0
			? selectedTags.map((tag) => tag.charAt(0).toUpperCase() + tag.slice(1)).join(", ")
			: t("marketplace:filters.tags.label")

	return (
		<div className="flex-1">
			<Popover open={isTagPopoverOpen} onOpenChange={setIsTagPopoverOpen}>
				<PopoverTrigger asChild>
					<Button
						variant="combobox"
						role="combobox"
						aria-expanded={isTagPopoverOpen}
						className="w-full justify-between">
						<span className="truncate">{triggerLabel}</span>
						<ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
					</Button>
				</PopoverTrigger>
				<PopoverContent
					className="w-[var(--radix-popover-trigger-width)] p-0"
					onClick={(e) => e.stopPropagation()}>
					<Command>
						<div className="relative">
							<CommandInput
								className="h-9 pr-8"
								placeholder={t("marketplace:filters.tags.placeholder")}
								value={tagSearch}
								onValueChange={setTagSearch}
							/>
							{tagSearch && (
								<Button
									variant="ghost"
									size="icon"
									className="absolute right-1 top-1/2 transform -translate-y-1/2 h-7 w-7"
									aria-label={t("history:clearSearch")}
									onClick={() => setTagSearch("")}>
									<X className="h-4 w-4" />
								</Button>
							)}
						</div>
						<CommandList className="max-h-[200px] overflow-y-auto bg-vscode-dropdown-background divide-y divide-frame">
							<CommandEmpty className="p-2 text-sm text-vscode-descriptionForeground">
								{t("marketplace:filters.tags.noResults")}
							</CommandEmpty>
							<CommandGroup>
								{filteredTags.map((tag) => {
									const isSelected = selectedTags.includes(tag)
									return (
										<CommandItem
											key={tag}
											value={tag}
											onSelect={() => onToggleTag(tag)}
											data-selected={isSelected}
											className="grid grid-cols-[1rem_1fr] gap-2 cursor-pointer text-sm capitalize"
											onMouseDown={(e) => {
												e.stopPropagation()
												e.preventDefault()
											}}>
											{isSelected ? (
												<span className="codicon codicon-check" aria-hidden="true" />
											) : (
												<span />
											)}
											{tag}
										</CommandItem>
									)
								})}
							</CommandGroup>
						</CommandList>
					</Command>
				</PopoverContent>
			</Popover>
		</div>
	)
}

export interface MarketplaceFilterBarProps {
	filters: ViewState["filters"]
	allTags: string[]
	filteredTags: string[]
	filterByType?: "skill" | "mcp" | "mode"
	onUpdateFilters: (filters: Partial<ViewState["filters"]>) => void
}

export function MarketplaceFilterBar({
	filters,
	allTags,
	filteredTags,
	filterByType,
	onUpdateFilters,
}: MarketplaceFilterBarProps) {
	const { t } = useAppTranslation()

	const searchPlaceholder =
		filterByType === "skill"
			? t("marketplace:filters.search.placeholderSkill")
			: filterByType === "mcp"
				? t("marketplace:filters.search.placeholderMcp")
				: filterByType === "mode"
					? t("marketplace:filters.search.placeholderMode")
					: t("marketplace:filters.search.placeholder")

	const handleToggleTag = (tag: string) => {
		const isSelected = filters.tags.includes(tag)
		const nextTags = isSelected ? filters.tags.filter((t) => t !== tag) : [...filters.tags, tag]
		onUpdateFilters({ tags: nextTags })
	}

	return (
		<div className="mb-4">
			<div className="relative">
				<Input
					type="text"
					placeholder={searchPlaceholder}
					value={filters.search}
					onChange={(e) => onUpdateFilters({ search: e.target.value })}
				/>
			</div>
			<div className="mt-2 flex gap-2">
				<Select
					value={filters.installed}
					onValueChange={(value: "all" | "installed" | "not_installed") =>
						onUpdateFilters({ installed: value })
					}>
					<SelectTrigger className="flex-1">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="all">{t("marketplace:filters.installed.all")}</SelectItem>
						<SelectItem value="installed">{t("marketplace:filters.installed.installed")}</SelectItem>
						<SelectItem value="not_installed">{t("marketplace:filters.installed.notInstalled")}</SelectItem>
					</SelectContent>
				</Select>
				{allTags.length > 0 && (
					<TagFilterPopover
						filteredTags={filteredTags}
						selectedTags={filters.tags}
						onToggleTag={handleToggleTag}
					/>
				)}
			</div>
			{filters.tags.length > 0 && (
				<div className="text-xs text-vscode-descriptionForeground mt-2 flex items-center justify-between">
					<div className="flex items-center">
						<span className="codicon codicon-tag mr-1" aria-hidden="true"></span>
						{t("marketplace:filters.tags.selected")}
					</div>
					<Button
						className="shadow-none font-normal flex items-center gap-1 h-auto py-0.5 px-1.5 text-xs"
						size="sm"
						variant="secondary"
						onClick={(e) => {
							e.stopPropagation()
							onUpdateFilters({ tags: [] })
						}}>
						<span className="codicon codicon-close" aria-hidden="true"></span>
						{t("marketplace:filters.tags.clear")}
					</Button>
				</div>
			)}
		</div>
	)
}
