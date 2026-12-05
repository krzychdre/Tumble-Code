import React from "react"

import { useAppTranslation } from "@/i18n/TranslationContext"
import { LabeledCheckbox, StandardTooltip } from "@src/components/ui"

interface ReasoningModeProControlProps {
	reasoningModePro?: boolean
	onChange: (field: "reasoningModePro", value: boolean) => void
}

/** The profile's `reasoningModePro` flag; unset reads as off, like the request path. */
export const ReasoningModeProControl: React.FC<ReasoningModeProControlProps> = ({ reasoningModePro, onChange }) => {
	const { t } = useAppTranslation()

	return (
		<div className="flex items-center gap-1">
			<LabeledCheckbox
				checked={reasoningModePro === true}
				onCheckedChange={(checked) => onChange("reasoningModePro", checked)}>
				<span className="font-medium">{t("settings:providers.reasoningModePro.label")}</span>
			</LabeledCheckbox>
			<StandardTooltip content={t("settings:providers.reasoningModePro.tooltip")}>
				<i className="codicon codicon-info text-vscode-descriptionForeground text-xs" aria-hidden="true" />
			</StandardTooltip>
		</div>
	)
}
