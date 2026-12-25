import { useRef, useEffect, useState, useCallback } from "react"
import type { LucideIcon } from "lucide-react"

import { useSettingsSearch, SearchResult, SearchableSettingData } from "./useSettingsSearch"
import { SectionName } from "./SettingsView"
import { SettingsSearchInput } from "./SettingsSearchInput"
import { SettingsSearchResults } from "./SettingsSearchResults"

interface SettingsSearchProps {
	index: SearchableSettingData[]
	onNavigate: (section: SectionName, settingId: string) => void
	sections: { id: SectionName; icon: LucideIcon }[]
}

export function SettingsSearch({ index, onNavigate, sections }: SettingsSearchProps) {
	const inputRef = useRef<HTMLInputElement>(null)
	const { searchQuery, setSearchQuery, results, isOpen, setIsOpen, clearSearch } = useSettingsSearch({ index })
	const [highlightedResultId, setHighlightedResultId] = useState<string | undefined>(undefined)

	// Handle selection of a search result
	const handleSelectResult = useCallback(
		(result: SearchResult) => {
			onNavigate(result.section, result.settingId)
			clearSearch()
			setHighlightedResultId(undefined)
			setIsOpen(false)
		},
		[onNavigate, clearSearch, setIsOpen],
	)

	// Focus the search input on Cmd/Ctrl+K while Settings is open.
	useEffect(() => {
		const handleGlobalKeyDown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault()
				inputRef.current?.focus()
				setIsOpen(true)
			}
		}
		window.addEventListener("keydown", handleGlobalKeyDown)
		return () => window.removeEventListener("keydown", handleGlobalKeyDown)
	}, [setIsOpen])

	// Keyboard navigation inside search results
	const moveHighlight = useCallback(
		(direction: 1 | -1) => {
			if (!results.length) return
			const flatIds = results.map((r) => r.settingId)
			const currentIndex = highlightedResultId ? flatIds.indexOf(highlightedResultId) : -1
			const nextIndex = (currentIndex + direction + flatIds.length) % flatIds.length
			setHighlightedResultId(flatIds[nextIndex])
		},
		[highlightedResultId, results],
	)

	const handleSearchKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLInputElement>) => {
			if (event.key === "Escape") {
				setIsOpen(false)
				setHighlightedResultId(undefined)
				inputRef.current?.blur()
				return
			}

			if (!results.length) return

			if (event.key === "ArrowDown") {
				event.preventDefault()
				moveHighlight(1)
				return
			}

			if (event.key === "ArrowUp") {
				event.preventDefault()
				moveHighlight(-1)
				return
			}

			if (event.key === "Enter" && highlightedResultId) {
				event.preventDefault()
				const selected = results.find((r) => r.settingId === highlightedResultId)
				if (selected) {
					handleSelectResult(selected)
				}
				return
			}
		},
		[handleSelectResult, highlightedResultId, moveHighlight, results, setIsOpen],
	)

	// Keep the highlight on a shown result: the current one while it still matches, else the first; none while
	// the dropdown is closed or empty.
	const validHighlightId =
		!isOpen || !results.length
			? undefined
			: highlightedResultId && results.some((r) => r.settingId === highlightedResultId)
				? highlightedResultId
				: results[0].settingId
	if (validHighlightId !== highlightedResultId) {
		setHighlightedResultId(validHighlightId)
	}

	// Ensure highlighted search result stays visible within dropdown
	useEffect(() => {
		if (!highlightedResultId || !isOpen) return

		const element = document.getElementById(`settings-search-result-${highlightedResultId}`)
		element?.scrollIntoView({ block: "nearest" })
	}, [highlightedResultId, isOpen])

	return (
		<div className="relative justify-end">
			<SettingsSearchInput
				value={searchQuery}
				onChange={setSearchQuery}
				onFocus={() => setIsOpen(true)}
				onBlur={() => setTimeout(() => setIsOpen(false), 200)}
				onKeyDown={handleSearchKeyDown}
				inputRef={inputRef}
			/>
			{searchQuery && isOpen && (
				<div className="absolute top-full left-0 w-full mt-1 border border-frame-hover bg-vscode-dropdown-background overflow-hidden rounded-floating shadow-lg z-50">
					<SettingsSearchResults
						results={results}
						query={searchQuery}
						onSelectResult={handleSelectResult}
						sections={sections}
						highlightedResultId={highlightedResultId}
					/>
				</div>
			)}
		</div>
	)
}
