import React from "react"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { IconButton, StandardTooltip } from "@/components/ui"

interface MermaidActionButtonsProps {
	onZoom?: (e: React.MouseEvent) => void
	onCopy: (e: React.MouseEvent) => void
	onSave?: (e: React.MouseEvent) => void
	/** Omitted where there is no source to show (an image). */
	onViewCode?: () => void
	copyFeedback: boolean
}

export const MermaidActionButtons: React.FC<MermaidActionButtonsProps> = ({
	onZoom,
	onCopy,
	onSave,
	onViewCode,
	copyFeedback,
}) => {
	const { t } = useAppTranslation()

	return (
		<>
			{onZoom && (
				<StandardTooltip content={t("common:mermaid.buttons.zoom")}>
					<IconButton
						aria-label={t("common:mermaid.buttons.zoom")}
						variant="toolbar"
						icon="zoom-in"
						onClick={onZoom}
					/>
				</StandardTooltip>
			)}
			{onViewCode && (
				<StandardTooltip content={t("common:mermaid.buttons.viewCode")}>
					<IconButton
						aria-label={t("common:mermaid.buttons.viewCode")}
						variant="toolbar"
						icon="code"
						onClick={(e: React.MouseEvent) => {
							e.stopPropagation()
							onViewCode()
						}}
					/>
				</StandardTooltip>
			)}
			<StandardTooltip content={t("common:mermaid.buttons.copy")}>
				<IconButton
					aria-label={t("common:mermaid.buttons.copy")}
					variant="toolbar"
					icon={copyFeedback ? "check" : "copy"}
					onClick={onCopy}
				/>
			</StandardTooltip>
			{onSave && (
				<StandardTooltip content={t("common:mermaid.buttons.save")}>
					<IconButton
						aria-label={t("common:mermaid.buttons.save")}
						variant="toolbar"
						icon="save"
						onClick={onSave}
					/>
				</StandardTooltip>
			)}
		</>
	)
}
