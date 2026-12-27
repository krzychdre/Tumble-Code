import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Button } from "@src/components/ui"

import type { ProviderFormProps } from "../shared"
import { useServerCapabilityProbe } from "./useServerCapabilityProbe"

type ServerCapabilityProbeProps = ProviderFormProps & {
	getCurrentHeaders: () => Record<string, string>
}

export const ServerCapabilityProbe = ({
	apiConfiguration,
	setApiConfigurationField,
	getCurrentHeaders,
}: ServerCapabilityProbeProps) => {
	const { t } = useAppTranslation()
	const { probeStatus, handleDetectFromServer } = useServerCapabilityProbe({
		apiConfiguration,
		setApiConfigurationField,
		getCurrentHeaders,
	})

	return (
		<>
			<div className="flex items-start justify-between gap-2">
				<div className="text-sm text-vscode-descriptionForeground whitespace-pre-line">
					{t("settings:providers.customModel.capabilities")}
				</div>
				<Button
					variant="secondary"
					className="shrink-0"
					disabled={!apiConfiguration?.openAiBaseUrl?.trim() || probeStatus.kind === "probing"}
					onClick={handleDetectFromServer}>
					{probeStatus.kind === "probing"
						? t("settings:providers.customModel.detectFromServer.detecting")
						: t("settings:providers.customModel.detectFromServer.button")}
				</Button>
			</div>
			{probeStatus.kind === "detected" && (
				<div className="text-xs text-vscode-descriptionForeground">
					{t("settings:providers.customModel.detectFromServer.detected", {
						details: probeStatus.details,
					})}
				</div>
			)}
			{probeStatus.kind === "noMetadata" && (
				<div className="text-xs text-vscode-descriptionForeground">
					{t("settings:providers.customModel.detectFromServer.noMetadata")}
				</div>
			)}
			{probeStatus.kind === "failed" && (
				<div className="text-xs text-vscode-errorForeground">
					{t("settings:providers.customModel.detectFromServer.failed", { error: probeStatus.error })}
				</div>
			)}
		</>
	)
}
