import React, { memo, useState } from "react"
import { Trans } from "react-i18next"

import type { ClineMessage } from "@tumble-code/types"
import { safeJsonParse } from "@tumble-code/core/browser"

import { vscode } from "@src/utils/vscode"
import { Button } from "@src/components/ui"

type AutoApprovedRequestLimitWarningProps = {
	message: ClineMessage
}

export const AutoApprovedRequestLimitWarning = memo(({ message }: AutoApprovedRequestLimitWarningProps) => {
	const [buttonClicked, setButtonClicked] = useState(false)
	const parsed = safeJsonParse<{ count?: number; type?: string }>(message.text, {})
	const safeData = parsed && typeof parsed === "object" ? parsed : {}
	const count = safeData.count
	const type = typeof safeData.type === "string" ? safeData.type : "requests"

	if (buttonClicked) {
		return null
	}

	const isCostLimit = type === "cost"
	const titleKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.title"
		: "ask.autoApprovedRequestLimitReached.title"
	const descriptionKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.description"
		: "ask.autoApprovedRequestLimitReached.description"
	const buttonKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.button"
		: "ask.autoApprovedRequestLimitReached.button"

	return (
		<>
			<div style={{ display: "flex", alignItems: "center", gap: "8px", color: "var(--vscode-foreground)" }}>
				<span className="codicon codicon-warning" aria-hidden="true" />
				<span style={{ fontWeight: "bold" }}>
					<Trans i18nKey={titleKey} ns="chat" />
				</span>
			</div>

			<div
				className="bg-surface border border-frame rounded-control flex flex-col gap-3"
				style={{
					display: "flex",
					marginTop: "15px",
					padding: "14px 16px 22px",
					justifyContent: "center",
				}}>
				<div className="flex justify-between items-center">
					<Trans i18nKey={descriptionKey} ns="chat" values={{ count }} />
				</div>
				<Button
					style={{ width: "100%", padding: "6px" }}
					onClick={(e) => {
						e.preventDefault()
						setButtonClicked(true)
						vscode.postMessage({ type: "askResponse", askResponse: "yesButtonClicked" })
					}}>
					<Trans i18nKey={buttonKey} ns="chat" />
				</Button>
			</div>
		</>
	)
})
