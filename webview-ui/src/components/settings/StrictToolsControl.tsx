import React from "react"

import { useAppTranslation } from "@/i18n/TranslationContext"
import { LabeledCheckbox, StandardTooltip } from "@src/components/ui"

interface StrictToolsControlProps {
	strictTools?: boolean
	onChange: (field: "strictTools", value: boolean) => void
}

/** The profile's `strictTools` flag; unset reads as off, like the request path. */
export const StrictToolsControl: React.FC<StrictToolsControlProps> = ({ strictTools, onChange }) => {
	const { t } = useAppTranslation()

	return (
		<div className="flex items-center gap-1">
			<LabeledCheckbox
				checked={strictTools === true}
				onCheckedChange={(checked) => onChange("strictTools", checked)}>
				<span className="font-medium">{t("settings:advanced.strictTools.label")}</span>
			</LabeledCheckbox>
			<StandardTooltip content={t("settings:advanced.strictTools.tooltip")}>
				<i className="codicon codicon-info text-vscode-descriptionForeground text-xs" aria-hidden="true" />
			</StandardTooltip>
		</div>
	)
}
