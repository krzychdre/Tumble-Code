import { useCallback, useState } from "react"

import { type ModelRecord, type OrganizationAllowList, litellmDefaultModelId } from "@tumble-code/types"

import { useProviderModels } from "@src/hooks/models/useProviderModels"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Button, LabeledCheckbox, Spinner, Input } from "@src/components/ui"

import { ModelPicker } from "../ModelPicker"
import { type ProviderFormProps, useProviderField } from "./shared"
import { checkboxDescription, settingDescription } from "../SettingsCard"

const EMPTY_MODELS: ModelRecord = {}

type LiteLLMProps = ProviderFormProps & {
	organizationAllowList: OrganizationAllowList
	modelValidationError?: string
	simplifySettings?: boolean
}

export const LiteLLM = ({
	apiConfiguration,
	setApiConfigurationField,
	organizationAllowList,
	modelValidationError,
	simplifySettings,
}: LiteLLMProps) => {
	const { t } = useAppTranslation()
	const {
		models: rawLitellmModels,
		isLoading: isLoadingModels,
		refresh: refreshModels,
		error: providerModelsError,
	} = useProviderModels("litellm", {
		liteLlmApiKey: apiConfiguration.litellmApiKey,
		liteLlmBaseUrl: apiConfiguration.litellmBaseUrl,
	})
	const litellmModels = rawLitellmModels ?? EMPTY_MODELS
	const [refreshStatus, setRefreshStatus] = useState<"idle" | "loading" | "success" | "error">("idle")
	const [refreshError, setRefreshError] = useState<string | undefined>()
	const [refreshStartModels, setRefreshStartModels] = useState<ModelRecord | null>(null)
	const [refreshStartError, setRefreshStartError] = useState<string | undefined>(undefined)
	const [refreshSawLoading, setRefreshSawLoading] = useState(false)

	// Wait until the active refresh cycle either enters/leaves loading or yields
	// a new result reference, so stale cached models/errors do not settle early.
	if (refreshStatus === "loading") {
		if (isLoadingModels) {
			if (!refreshSawLoading) {
				setRefreshSawLoading(true)
			}
		} else {
			const resultChanged = litellmModels !== refreshStartModels || providerModelsError !== refreshStartError
			if (refreshSawLoading || resultChanged) {
				if (providerModelsError) {
					setRefreshStatus("error")
					setRefreshError(providerModelsError)
				} else if (Object.keys(litellmModels).length > 0) {
					setRefreshStatus("success")
				} else if (refreshSawLoading) {
					setRefreshStatus("idle")
				}
			}
		}
	}

	const handleInputChange = useProviderField(setApiConfigurationField)

	const handleRefreshModels = useCallback(() => {
		setRefreshStatus("loading")
		setRefreshError(undefined)
		setRefreshStartModels(litellmModels)
		setRefreshStartError(providerModelsError)
		setRefreshSawLoading(isLoadingModels)

		const key = apiConfiguration.litellmApiKey
		const url = apiConfiguration.litellmBaseUrl

		if (!key || !url) {
			setRefreshStatus("error")
			setRefreshError(t("settings:providers.refreshModels.missingConfig"))
			return
		}

		refreshModels()
	}, [apiConfiguration, isLoadingModels, litellmModels, providerModelsError, refreshModels, t])

	return (
		<>
			<label className="block w-full leading-[normal]">
				<span className="block font-medium mb-1">{t("settings:providers.litellmBaseUrl")}</span>
				<Input
					value={apiConfiguration?.litellmBaseUrl || ""}
					onChange={handleInputChange("litellmBaseUrl")}
					placeholder={t("settings:placeholders.baseUrl")}
				/>
			</label>

			<div>
				<label className="block w-full leading-[normal]">
					<span className="block font-medium mb-1">{t("settings:providers.litellmApiKey")}</span>
					<Input
						value={apiConfiguration?.litellmApiKey || ""}
						type="password"
						onChange={handleInputChange("litellmApiKey")}
						placeholder={t("settings:placeholders.apiKey")}
					/>
				</label>

				<div className={settingDescription}>{t("settings:providers.apiKeyStorageNotice")}</div>
			</div>

			<Button
				variant="outline"
				onClick={handleRefreshModels}
				disabled={
					refreshStatus === "loading" || !apiConfiguration.litellmApiKey || !apiConfiguration.litellmBaseUrl
				}
				className="w-full">
				<div className="flex items-center gap-2">
					{refreshStatus === "loading" ? (
						<Spinner className="size-4" />
					) : (
						<span className="codicon codicon-refresh" aria-hidden="true" />
					)}
					{t("settings:providers.refreshModels.label")}
				</div>
			</Button>
			{refreshStatus === "loading" && (
				<div className="text-sm text-vscode-descriptionForeground">
					{t("settings:providers.refreshModels.loading")}
				</div>
			)}
			{refreshStatus === "success" && (
				<div className="text-sm text-vscode-foreground">{t("settings:providers.refreshModels.success")}</div>
			)}
			{refreshStatus === "error" && (
				<div className="text-sm text-vscode-errorForeground">
					{refreshError || t("settings:providers.refreshModels.error")}
				</div>
			)}
			<ModelPicker
				apiConfiguration={apiConfiguration}
				defaultModelId={litellmDefaultModelId}
				models={litellmModels}
				modelIdKey="litellmModelId"
				serviceName="LiteLLM"
				serviceUrl="https://docs.litellm.ai/"
				setApiConfigurationField={setApiConfigurationField}
				organizationAllowList={organizationAllowList}
				errorMessage={modelValidationError}
				simplifySettings={simplifySettings}
			/>

			{/* Show prompt caching option if the selected model supports it */}
			{(() => {
				const selectedModelId = apiConfiguration.litellmModelId || litellmDefaultModelId
				const selectedModel = litellmModels[selectedModelId]
				if (selectedModel?.supportsPromptCache) {
					return (
						<div className="mt-4">
							<LabeledCheckbox
								checked={apiConfiguration.litellmUsePromptCache || false}
								onChange={(e: any) => {
									setApiConfigurationField("litellmUsePromptCache", e.target.checked)
								}}>
								<span className="font-medium">{t("settings:providers.enablePromptCaching")}</span>
							</LabeledCheckbox>
							<div className={checkboxDescription}>
								{t("settings:providers.enablePromptCachingTitle")}
							</div>
						</div>
					)
				}
				return null
			})()}
		</>
	)
}
