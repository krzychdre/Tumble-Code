import React, { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react"

import { mentionRegex, unescapeSpaces } from "@tumble-code/core/browser"
import type { Command, ExtensionMessage, ModeConfig } from "@tumble-code/types"

import { WebviewMessage } from "@tumble-code/types"
import { Mode } from "@shared/modes"

import { vscode } from "@src/utils/vscode"
import { useExtensionSelector } from "@src/context/ExtensionStateContext"
import {
	ContextMenuOptionType,
	getContextMenuOptions,
	insertMention,
	isSelectableOption,
	removeMention,
	shouldShowContextMenu,
	SearchResult,
} from "@src/utils/context-mentions"
import { onExtensionMessage } from "@src/utils/extensionBus"

// Initial selection when the menu opens: the first command after the "Commands" section header of the
// "/" menu, and the Folder entry of the empty "@" menu (Problems, Terminal, URL, Folder, File, Git).
const FIRST_COMMAND_INDEX = 1
const EMPTY_MENTION_DEFAULT_INDEX = 3

interface UseMentionMenuOptions {
	textAreaRef: RefObject<HTMLTextAreaElement | null>
	inputValue: string
	setInputValue: (value: string) => void
	setMode: (value: Mode) => void
	/** The composer's cursor, shared with paste and drop handling. */
	cursorPosition: number
	setCursorPosition: (position: number) => void
	/** Cursor position to apply after the next input value render. */
	setIntendedCursorPosition: (position: number | null) => void
	allModes: ModeConfig[]
	commands: Command[] | undefined
}

/**
 * The composer's "@" mention and "/" command menu: when it opens, what it lists (opened tabs, workspace
 * files, file and commit search results from the extension, modes, commands), keyboard navigation,
 * inserting the selected option, and backspace over a whole mention.
 *
 * The caller renders `ContextMenu` with `menuProps` inside `contextMenuContainerRef`, calls
 * `updateMenuForInput` from the textarea change handler, and gives `handleMenuKeyDown` and
 * `handleMentionBackspace` the key events in that order.
 */
export function useMentionMenu({
	textAreaRef,
	inputValue,
	setInputValue,
	setMode,
	cursorPosition,
	setCursorPosition,
	setIntendedCursorPosition,
	allModes,
	commands,
}: UseMentionMenuOptions) {
	const filePaths = useExtensionSelector((s) => s.filePaths)
	const openedTabs = useExtensionSelector((s) => s.openedTabs)

	const [gitCommits, setGitCommits] = useState<any[]>([])
	const [fileSearchResults, setFileSearchResults] = useState<SearchResult[]>([])
	const [searchLoading, setSearchLoading] = useState(false)
	const [searchRequestId, setSearchRequestId] = useState<string>("")
	const [showContextMenu, setShowContextMenu] = useState(false)
	const [searchQuery, setSearchQuery] = useState("")
	// True from a mousedown on the menu until that click ends: the textarea blur the mousedown
	// causes consumes it, and the next mouseup clears it when no blur came (the textarea was not
	// focused). A ref, because nothing renders it.
	const isMouseDownOnMenuRef = useRef(false)
	const [selectedMenuIndex, setSelectedMenuIndex] = useState(-1)
	const [selectedType, setSelectedType] = useState<ContextMenuOptionType | null>(null)
	const [justDeletedSpaceAfterMention, setJustDeletedSpaceAfterMention] = useState(false)
	const contextMenuContainerRef = useRef<HTMLDivElement>(null)
	// Ref to store the search timeout.
	const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null)

	const clearSearchTimeout = useCallback(() => {
		if (searchTimeoutRef.current) {
			clearTimeout(searchTimeoutRef.current)
			searchTimeoutRef.current = null
		}
	}, [])

	useEffect(() => {
		return () => {
			clearSearchTimeout()
		}
	}, [clearSearchTimeout])

	const hideMenu = useCallback(() => {
		clearSearchTimeout()
		setShowContextMenu(false)
		setSelectedType(null)
	}, [clearSearchTimeout])

	// Commit and file search results.
	useEffect(() => {
		const messageHandler = (message: ExtensionMessage) => {
			if (message.type === "commitSearchResults") {
				const commits = (message.commits ?? []).map((commit: any) => ({
					type: ContextMenuOptionType.Git,
					value: commit.hash,
					label: commit.subject,
					description: `${commit.shortHash} by ${commit.author} on ${commit.date}`,
					icon: "$(git-commit)",
				}))

				setGitCommits(commits)
			} else if (message.type === "fileSearchResults") {
				if (message.requestId === searchRequestId) {
					setSearchLoading(false)
					setFileSearchResults((message.results as SearchResult[] | undefined) || [])
				}
			}
		}

		return onExtensionMessage(["commitSearchResults", "fileSearchResults"], messageHandler)
	}, [searchRequestId])

	// Fetch git commits when Git is selected or when typing a hash. Each request
	// runs git on the host, so typing waits 200ms like the file search; opening
	// the commit submenu asks at once.
	useEffect(() => {
		if (selectedType === ContextMenuOptionType.Git || /^[a-f0-9]+$/i.test(searchQuery)) {
			const message: WebviewMessage = {
				type: "searchCommits",
				query: searchQuery || "",
			} as const
			if (!searchQuery) {
				vscode.postMessage(message)
				return
			}
			const timer = setTimeout(() => vscode.postMessage(message), 200)
			return () => clearTimeout(timer)
		}
	}, [selectedType, searchQuery])

	const queryItems = useMemo(() => {
		return [
			{ type: ContextMenuOptionType.Problems, value: "problems" },
			{ type: ContextMenuOptionType.Terminal, value: "terminal" },
			...gitCommits,
			...openedTabs
				.filter((tab) => tab.path)
				.map((tab) => ({
					type: ContextMenuOptionType.OpenedFile,
					value: "/" + tab.path,
				})),
			...filePaths
				.map((file) => "/" + file)
				.filter((path) => !openedTabs.some((tab) => tab.path && "/" + tab.path === path)) // Filter out paths that are already in openedTabs
				.map((path) => ({
					type: path.endsWith("/") ? ContextMenuOptionType.Folder : ContextMenuOptionType.File,
					value: path,
				})),
		]
	}, [filePaths, gitCommits, openedTabs])

	useEffect(() => {
		const handleClickOutside = (event: MouseEvent) => {
			if (contextMenuContainerRef.current && !contextMenuContainerRef.current.contains(event.target as Node)) {
				hideMenu()
			}
		}

		if (showContextMenu) {
			document.addEventListener("mousedown", handleClickOutside)
		}

		return () => {
			document.removeEventListener("mousedown", handleClickOutside)
		}
	}, [showContextMenu, hideMenu])

	const handleMentionSelect = useCallback(
		(type: ContextMenuOptionType, value?: string) => {
			if (type === ContextMenuOptionType.NoResults) {
				return
			}

			if (type === ContextMenuOptionType.Mode && value) {
				// Handle mode selection.
				setMode(value)
				setInputValue("")
				hideMenu()
				vscode.postMessage({ type: "mode", text: value })
				return
			}

			if (type === ContextMenuOptionType.Command && value) {
				// Handle command selection.
				setSelectedMenuIndex(-1)
				setInputValue("")
				hideMenu()

				// Insert the command mention into the textarea
				const commandMention = `/${value}`
				setInputValue(commandMention + " ")
				setCursorPosition(commandMention.length + 1)
				setIntendedCursorPosition(commandMention.length + 1)

				// Focus the textarea
				setTimeout(() => {
					if (textAreaRef.current) {
						textAreaRef.current.focus()
					}
				}, 0)
				return
			}

			if (
				type === ContextMenuOptionType.File ||
				type === ContextMenuOptionType.Folder ||
				type === ContextMenuOptionType.Git
			) {
				if (!value) {
					setSelectedType(type)
					setSearchQuery("")
					setSelectedMenuIndex(0)
					return
				}
			}

			hideMenu()

			if (textAreaRef.current) {
				let insertValue = value || ""
				if (type === ContextMenuOptionType.Problems) {
					insertValue = "problems"
				} else if (type === ContextMenuOptionType.Terminal) {
					insertValue = "terminal"
				}

				// Determine if this is a slash command selection
				const isSlashCommand = type === ContextMenuOptionType.Mode || type === ContextMenuOptionType.Command

				const { newValue, mentionIndex } = insertMention(
					textAreaRef.current.value,
					cursorPosition,
					insertValue,
					isSlashCommand,
				)

				setInputValue(newValue)
				const spaceIndex = newValue.indexOf(" ", mentionIndex + insertValue.length)
				const newCursorPosition = spaceIndex === -1 ? newValue.length : spaceIndex + 1
				setCursorPosition(newCursorPosition)
				setIntendedCursorPosition(newCursorPosition)

				// Scroll to cursor.
				setTimeout(() => {
					if (textAreaRef.current) {
						textAreaRef.current.blur()
						textAreaRef.current.focus()
					}
				}, 0)
			}
		},
		[setInputValue, cursorPosition, setMode, setCursorPosition, setIntendedCursorPosition, textAreaRef, hideMenu],
	)

	const getMenuOptions = useCallback(
		() => getContextMenuOptions(searchQuery, selectedType, queryItems, fileSearchResults, allModes, commands),
		[searchQuery, selectedType, queryItems, fileSearchResults, allModes, commands],
	)

	/** Menu navigation and selection keys. Returns true when the menu consumed the key. */
	const handleMenuKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
			if (!showContextMenu) {
				return false
			}

			if (event.key === "Escape") {
				event.preventDefault()
				if (selectedType !== null) {
					setSelectedType(null)
					setSelectedMenuIndex(EMPTY_MENTION_DEFAULT_INDEX)
				} else {
					hideMenu()
				}
				return true
			}

			if (event.key === "ArrowUp" || event.key === "ArrowDown") {
				event.preventDefault()
				setSelectedMenuIndex((prevIndex) => {
					const direction = event.key === "ArrowUp" ? -1 : 1
					const options = getMenuOptions()
					if (options.length === 0) return prevIndex

					const selectableOptions = options.filter(isSelectableOption)

					if (selectableOptions.length === 0) return -1 // No selectable options

					// Find the index of the next selectable option
					const currentSelectableIndex = selectableOptions.findIndex(
						(option) => option === options[prevIndex],
					)

					const newSelectableIndex =
						(currentSelectableIndex + direction + selectableOptions.length) % selectableOptions.length

					// Find the index of the selected option in the original options array
					return options.findIndex((option) => option === selectableOptions[newSelectableIndex])
				})
				return true
			}

			if ((event.key === "Enter" || event.key === "Tab") && selectedMenuIndex !== -1) {
				event.preventDefault()
				const selectedOption = getMenuOptions()[selectedMenuIndex]
				if (selectedOption && isSelectableOption(selectedOption)) {
					handleMentionSelect(selectedOption.type, selectedOption.value)
				}
				return true
			}

			return false
		},
		[showContextMenu, selectedType, selectedMenuIndex, handleMentionSelect, getMenuOptions, hideMenu],
	)

	/**
	 * Backspace right after "@mention ": the first press steps over the space (or deletes it when nothing
	 * follows), the next one removes the whole mention.
	 */
	const handleMentionBackspace = useCallback(
		(event: React.KeyboardEvent<HTMLTextAreaElement>) => {
			const charBeforeCursor = inputValue[cursorPosition - 1]
			const charAfterCursor = inputValue[cursorPosition]

			const charBeforeIsWhitespace =
				charBeforeCursor === " " || charBeforeCursor === "\n" || charBeforeCursor === "\r"

			const charAfterIsWhitespace =
				charAfterCursor === " " || charAfterCursor === "\n" || charAfterCursor === "\r"

			// Checks if char before cursor is whitespace after a mention.
			if (
				charBeforeIsWhitespace &&
				// "$" is added to ensure the match occurs at the end of the string.
				inputValue.slice(0, cursorPosition - 1).match(new RegExp(mentionRegex.source + "$"))
			) {
				const newCursorPosition = cursorPosition - 1
				// If mention is followed by another word, then instead
				// of deleting the space separating them we just move
				// the cursor to the end of the mention.
				if (!charAfterIsWhitespace) {
					event.preventDefault()
					textAreaRef.current?.setSelectionRange(newCursorPosition, newCursorPosition)
					setCursorPosition(newCursorPosition)
				}

				setCursorPosition(newCursorPosition)
				setJustDeletedSpaceAfterMention(true)
			} else if (justDeletedSpaceAfterMention) {
				const { newText, newPosition } = removeMention(inputValue, cursorPosition)

				if (newText !== inputValue) {
					event.preventDefault()
					setInputValue(newText)
					setIntendedCursorPosition(newPosition) // Store the new cursor position in state
				}

				setJustDeletedSpaceAfterMention(false)
				hideMenu()
			} else {
				setJustDeletedSpaceAfterMention(false)
			}
		},
		[
			inputValue,
			cursorPosition,
			justDeletedSpaceAfterMention,
			setInputValue,
			setCursorPosition,
			setIntendedCursorPosition,
			textAreaRef,
			hideMenu,
		],
	)

	/** Opens, filters or closes the menu for the new textarea value, and starts the searches it needs. */
	const updateMenuForInput = useCallback(
		(newValue: string, newCursorPosition: number) => {
			const showMenu = shouldShowContextMenu(newValue, newCursorPosition)
			setShowContextMenu(showMenu)

			if (showMenu) {
				if (newValue.startsWith("/") && !newValue.includes(" ")) {
					clearSearchTimeout()
					// Handle slash command - request fresh commands
					const query = newValue
					setSearchQuery(query)
					setSelectedMenuIndex(FIRST_COMMAND_INDEX)
					// Request commands fresh each time slash menu is shown
					vscode.postMessage({ type: "requestCommands" })
				} else {
					// Existing @ mention handling.
					const lastAtIndex = newValue.lastIndexOf("@", newCursorPosition - 1)
					const query = newValue.slice(lastAtIndex + 1, newCursorPosition)
					setSearchQuery(query)

					// Send file search request if query is not empty.
					if (query.length > 0) {
						setSelectedMenuIndex(0)

						// Don't clear results until we have new ones. This
						// prevents flickering.

						// Clear any existing timeout.
						clearSearchTimeout()

						// Set a timeout to debounce the search requests.
						searchTimeoutRef.current = setTimeout(() => {
							searchTimeoutRef.current = null
							// Generate a request ID for this search.
							const reqId = Math.random().toString(36).substring(2, 9)
							setSearchRequestId(reqId)
							setSearchLoading(true)

							// Send message to extension to search files.
							vscode.postMessage({
								type: "searchFiles",
								query: unescapeSpaces(query),
								requestId: reqId,
							})
						}, 200) // 200ms debounce.
					} else {
						clearSearchTimeout()
						setSelectedMenuIndex(EMPTY_MENTION_DEFAULT_INDEX)
					}
				}
			} else {
				clearSearchTimeout()
				setSelectedType(null)
				setSearchQuery("")
				setSelectedMenuIndex(-1)
				setFileSearchResults([]) // Clear file search results.
			}
		},
		[clearSearchTimeout],
	)

	/** Textarea blur: hide the menu unless the user clicked on it. */
	const handleMenuBlur = useCallback(() => {
		if (isMouseDownOnMenuRef.current) {
			isMouseDownOnMenuRef.current = false
			return
		}
		hideMenu()
	}, [hideMenu])

	const handleMenuMouseDown = useCallback(() => {
		isMouseDownOnMenuRef.current = true
		window.addEventListener(
			"mouseup",
			() => {
				isMouseDownOnMenuRef.current = false
			},
			{ once: true },
		)
	}, [])

	const menuProps = {
		onSelect: handleMentionSelect,
		searchQuery,
		inputValue,
		onMouseDown: handleMenuMouseDown,
		selectedIndex: selectedMenuIndex,
		setSelectedIndex: setSelectedMenuIndex,
		selectedType,
		queryItems,
		modes: allModes,
		loading: searchLoading,
		dynamicSearchResults: fileSearchResults,
		commands,
	}

	return {
		showContextMenu,
		contextMenuContainerRef,
		menuProps,
		handleMenuKeyDown,
		handleMentionBackspace,
		updateMenuForInput,
		handleMenuBlur,
		closeMenu: hideMenu,
	}
}
