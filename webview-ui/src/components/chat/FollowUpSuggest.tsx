import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ClipboardCopy, Timer } from "lucide-react"

import { Button, StandardTooltip } from "@/components/ui"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionSelector } from "@src/context/ExtensionStateContext"
import { hasUsableAnswer, type SuggestionItem } from "@tumble-code/types"
import { cn } from "@/lib/utils"

const DEFAULT_FOLLOWUP_TIMEOUT_MS = 60000
const COUNTDOWN_INTERVAL_MS = 1000

interface FollowUpSuggestProps {
	suggestions?: SuggestionItem[]
	onSuggestionClick?: (suggestion: SuggestionItem, event?: React.MouseEvent) => void
	ts: number
	onCancelAutoApproval?: () => void
	isAnswered?: boolean
	isFollowUpAutoApprovalPaused?: boolean
}

export const FollowUpSuggest = ({
	suggestions = [],
	onSuggestionClick,
	ts = 1,
	onCancelAutoApproval,
	isAnswered = false,
	isFollowUpAutoApprovalPaused = false,
}: FollowUpSuggestProps) => {
	// P1: narrow slices.
	const autoApprovalEnabled = useExtensionSelector((s) => s.autoApprovalEnabled)
	const alwaysAllowFollowupQuestions = useExtensionSelector((s) => s.alwaysAllowFollowupQuestions)
	const followupAutoApproveTimeoutMs = useExtensionSelector((s) => s.followupAutoApproveTimeoutMs)
	const [suggestionSelected, setSuggestionSelected] = useState(false)
	const { t } = useAppTranslation()

	// Models (especially weak ones) sometimes emit suggestions with a blank, missing or
	// non-string answer. Those would render as empty buttons, and "Copy to input" would push
	// undefined into the chat input, so hide them.
	const visibleSuggestions = useMemo(() => suggestions.filter(hasUsableAnswer), [suggestions])

	// Count down while follow-up questions are auto-approved and nobody has answered, picked a suggestion
	// or started typing.
	const isCountingDown =
		!!autoApprovalEnabled &&
		!!alwaysAllowFollowupQuestions &&
		visibleSuggestions.length > 0 &&
		!suggestionSelected &&
		!isAnswered &&
		!isFollowUpAutoApprovalPaused
	const timeoutMs =
		typeof followupAutoApproveTimeoutMs === "number" && !isNaN(followupAutoApproveTimeoutMs)
			? followupAutoApproveTimeoutMs
			: DEFAULT_FOLLOWUP_TIMEOUT_MS
	const startCountdown = isCountingDown ? Math.floor(timeoutMs / 1000) : null
	const [countdown, setCountdown] = useState(startCountdown)
	const onCancelAutoApprovalRef = useRef(onCancelAutoApproval)
	useEffect(() => {
		onCancelAutoApprovalRef.current = onCancelAutoApproval
	}, [onCancelAutoApproval])

	// The countdown starts over whenever one of its inputs changes.
	const [countdownInputs, setCountdownInputs] = useState({
		isCountingDown,
		visibleSuggestions,
		timeoutMs,
	})
	if (
		countdownInputs.isCountingDown !== isCountingDown ||
		countdownInputs.visibleSuggestions !== visibleSuggestions ||
		countdownInputs.timeoutMs !== timeoutMs
	) {
		setCountdownInputs({ isCountingDown, visibleSuggestions, timeoutMs })
		setCountdown(startCountdown)
	}

	// Only notify the backend to cancel auto-approval when counting stops or the
	// component unmounts — not when unrelated props/suggestion identities change.
	useEffect(() => {
		if (!isCountingDown) {
			return
		}

		return () => {
			onCancelAutoApprovalRef.current?.()
		}
	}, [isCountingDown])

	useEffect(() => {
		if (!isCountingDown) {
			return
		}

		const intervalId = setInterval(() => {
			setCountdown((prevCountdown) => {
				if (prevCountdown === null || prevCountdown <= 1) {
					clearInterval(intervalId)
					return null
				}
				return prevCountdown - 1
			})
		}, COUNTDOWN_INTERVAL_MS)

		return () => {
			clearInterval(intervalId)
		}
	}, [isCountingDown, visibleSuggestions, timeoutMs])

	const handleSuggestionClick = useCallback(
		(suggestion: SuggestionItem, event: React.MouseEvent) => {
			// Mark a suggestion as selected if it's not a shift-click (which just copies to input)
			if (!event.shiftKey) {
				setSuggestionSelected(true)
				// Also notify parent component to cancel auto-approval timeout
				// This prevents race conditions between visual countdown and actual timeout
				onCancelAutoApproval?.()
			}

			// Pass the suggestion object to the parent component
			// The parent component will handle mode switching if needed
			onSuggestionClick?.(suggestion, event)
		},
		[onSuggestionClick, onCancelAutoApproval],
	)

	// Don't render if there are no usable suggestions or no click handler.
	if (visibleSuggestions.length === 0 || !onSuggestionClick) {
		return null
	}

	return (
		<div className="flex mb-2 flex-col h-full gap-2">
			{visibleSuggestions.map((suggestion, index) => {
				const isFirstSuggestion = index === 0

				return (
					<div key={`${suggestion.answer}-${ts}`} className="w-full relative group">
						<Button
							variant="outline"
							className={cn(
								"text-left whitespace-normal break-words w-full h-auto px-[10px] py-1.5 justify-start pr-8",
								"bg-surface hover:bg-surface-hover border-input-frame hover:border-input-frame-hover rounded-control",
								isFirstSuggestion &&
									countdown !== null &&
									!suggestionSelected &&
									!isAnswered &&
									"border-vscode-foreground/60 -mb-1",
							)}
							onClick={(event) => handleSuggestionClick(suggestion, event)}
							aria-label={suggestion.answer}>
							{suggestion.answer}
						</Button>
						{isFirstSuggestion && countdown !== null && !suggestionSelected && !isAnswered && (
							<p className="border border-t-0 border-vscode-foreground/60 rounded-b-control text-vscode-descriptionForeground text-xs m-0 mt-1 px-3 pt-2 pb-2">
								<Timer className="size-3 inline-block -mt-0.5 mr-1 animate-pulse-soft" />
								{t("chat:followUpSuggest.timerPrefix", { seconds: countdown })}
							</p>
						)}
						{suggestion.mode && (
							<div className="absolute bottom-0 right-0 text-[10px] text-vscode-descriptionForeground pl-1 pr-2.5 pt-0.5 pb-1.5 flex items-center gap-0.5 bg-transparent">
								<span
									className="codicon codicon-arrow-right"
									style={{ fontSize: "8px" }}
									aria-hidden="true"
								/>
								{suggestion.mode}
							</div>
						)}
						<StandardTooltip content={t("chat:followUpSuggest.copyToInput")}>
							<button
								type="button"
								aria-label={t("chat:followUpSuggest.copyToInput")}
								className="absolute cursor-pointer top-1.5 right-1.5 bg-transparent border-none px-0.5 rounded-control text-vscode-descriptionForeground hover:text-vscode-foreground transition-colors focus-ring"
								onClick={(e) => {
									e.stopPropagation()
									// Cancel the auto-approve timer when edit button is clicked
									setSuggestionSelected(true)
									onCancelAutoApproval?.()
									// Simulate shift-click by directly calling the handler with shiftKey=true.
									onSuggestionClick?.(suggestion, { ...e, shiftKey: true })
								}}>
								<ClipboardCopy className="w-4" aria-hidden="true" />
							</button>
						</StandardTooltip>
					</div>
				)
			})}
		</div>
	)
}
