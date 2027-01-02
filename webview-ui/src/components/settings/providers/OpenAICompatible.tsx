import { useCallback, useMemo, useRef } from "react"
import { LabeledCheckbox } from "@src/components/ui/labeled-checkbox"

import {
	type ModelInfo,
	type ReasoningEffort,
	type OrganizationAllowList,
	type ProviderSettingsWithId,
	openAiModelInfoSaneDefaults,
} from "@tumble-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Input } from "@src/components/ui"
import { useProviderModels } from "@src/hooks/models/useProviderModels"

import { noTransform } from "../transforms"
import { ModelPicker } from "../ModelPicker"
import { ThinkingBudget } from "../ThinkingBudget"
import { type ProviderFormProps, useProviderField } from "./shared"
import { checkboxDescription } from "../SettingsCard"
import { CustomHeadersEditor } from "./openai-compatible/CustomHeadersEditor"
import { ServerCapabilityProbe } from "./openai-compatible/ServerCapabilityProbe"
import { CustomModelInfoFields } from "./openai-compatible/CustomModelInfoFields"

type OpenAICompatibleProps = ProviderFormProps & {
	organizationAllowList: OrganizationAllowList
	modelValidationError?: string
	simplifySettings?: boolean
}

export const OpenAICompatible = ({
	apiConfiguration,
	setApiConfigurationField,
	organizationAllowList,
	modelValidationError,
	simplifySettings,
}: OpenAICompatibleProps) => {
	const { t } = useAppTranslation()

	const { modelIds: openAiModelIds } = useProviderModels("openai", {
		baseUrl: apiConfiguration.openAiBaseUrl,
		apiKey: apiConfiguration.openAiApiKey,
		headers: apiConfiguration.openAiHeaders,
	})
	const openAiModels = useMemo<Record<string, ModelInfo> | null>(
		() =>
			openAiModelIds
				? Object.fromEntries(openAiModelIds.map((modelId) => [modelId, openAiModelInfoSaneDefaults]))
				: null,
		[openAiModelIds],
	)

	const profileId = (apiConfiguration as ProviderSettingsWithId | undefined)?.id
	const handleInputChange = useProviderField(setApiConfigurationField)

	const liveHeadersRef = useRef<Record<string, string>>(apiConfiguration?.openAiHeaders || {})
	const handleDraftHeadersChange = useCallback((headers: Record<string, string>) => {
		liveHeadersRef.current = headers
	}, [])
	const getCurrentHeaders = useCallback(() => liveHeadersRef.current, [])

	return (
		<>
			<label className="block w-full leading-[normal]">
				<span className="block font-medium mb-1">{t("settings:providers.openAiBaseUrl")}</span>
				<Input
					value={apiConfiguration?.openAiBaseUrl || ""}
					type="url"
					onChange={handleInputChange("openAiBaseUrl")}
					placeholder={t("settings:placeholders.baseUrl")}
				/>
			</label>
			<label className="block w-full leading-[normal]">
				<span className="block font-medium mb-1">{t("settings:providers.apiKey")}</span>
				<Input
					value={apiConfiguration?.openAiApiKey || ""}
					type="password"
					onChange={handleInputChange("openAiApiKey")}
					placeholder={t("settings:placeholders.apiKey")}
				/>
			</label>
			<ModelPicker
				apiConfiguration={apiConfiguration}
				setApiConfigurationField={setApiConfigurationField}
				defaultModelId=""
				models={openAiModels}
				modelIdKey="openAiModelId"
				serviceName="OpenAI"
				serviceUrl="https://platform.openai.com"
				organizationAllowList={organizationAllowList}
				errorMessage={modelValidationError}
				simplifySettings={simplifySettings}
			/>
			<LabeledCheckbox
				checked={apiConfiguration?.openAiStreamingEnabled ?? true}
				onCheckedChange={handleInputChange("openAiStreamingEnabled", noTransform)}>
				{t("settings:modelInfo.enableStreaming")}
			</LabeledCheckbox>
			<div>
				<LabeledCheckbox
					checked={apiConfiguration?.includeMaxTokens ?? false}
					onCheckedChange={handleInputChange("includeMaxTokens", noTransform)}>
					{t("settings:includeMaxOutputTokens")}
				</LabeledCheckbox>
				<div className={checkboxDescription}>{t("settings:includeMaxOutputTokensDescription")}</div>
			</div>

			<CustomHeadersEditor
				profileId={profileId}
				openAiHeaders={apiConfiguration?.openAiHeaders}
				setApiConfigurationField={setApiConfigurationField}
				onDraftHeadersChange={handleDraftHeadersChange}
			/>

			<div className="flex flex-col gap-1">
				<LabeledCheckbox
					checked={apiConfiguration.enableReasoningEffort ?? false}
					onCheckedChange={(checked: boolean) => {
						setApiConfigurationField("enableReasoningEffort", checked)

						if (!checked) {
							const { reasoningEffort: _, ...openAiCustomModelInfo } =
								apiConfiguration.openAiCustomModelInfo || openAiModelInfoSaneDefaults

							setApiConfigurationField("openAiCustomModelInfo", openAiCustomModelInfo)
						}
					}}>
					{t("settings:providers.setReasoningLevel")}
				</LabeledCheckbox>
				{!!apiConfiguration.enableReasoningEffort && (
					<ThinkingBudget
						apiConfiguration={{
							...apiConfiguration,
							reasoningEffort: apiConfiguration.openAiCustomModelInfo?.reasoningEffort,
						}}
						setApiConfigurationField={(field, value) => {
							if (field === "reasoningEffort") {
								const openAiCustomModelInfo =
									apiConfiguration.openAiCustomModelInfo || openAiModelInfoSaneDefaults

								setApiConfigurationField("openAiCustomModelInfo", {
									...openAiCustomModelInfo,
									reasoningEffort: value as ReasoningEffort,
								})
							}
						}}
						modelInfo={{
							...(apiConfiguration.openAiCustomModelInfo || openAiModelInfoSaneDefaults),
							supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
						}}
					/>
				)}
			</div>
			<div>
				<LabeledCheckbox
					checked={apiConfiguration?.openAiPreserveReasoning ?? false}
					onCheckedChange={handleInputChange("openAiPreserveReasoning", noTransform)}>
					{t("settings:providers.preserveReasoning.label")}
				</LabeledCheckbox>
				<div className={checkboxDescription}>{t("settings:providers.preserveReasoning.description")}</div>
				{/* Trimming only acts on reasoning that is sent back, so the option
				    is offered only while "Return reasoning to the model" is on. */}
				{apiConfiguration?.openAiPreserveReasoning && (
					<div className="ml-6 mt-2">
						<LabeledCheckbox
							checked={apiConfiguration?.openAiTrimOldReasoning ?? false}
							onCheckedChange={handleInputChange("openAiTrimOldReasoning", noTransform)}>
							{t("settings:providers.trimOldReasoning.label")}
						</LabeledCheckbox>
						<div className={checkboxDescription}>
							{t("settings:providers.trimOldReasoning.description")}
						</div>
					</div>
				)}
			</div>
			<div className="flex flex-col gap-3">
				<ServerCapabilityProbe
					apiConfiguration={apiConfiguration}
					setApiConfigurationField={setApiConfigurationField}
					getCurrentHeaders={getCurrentHeaders}
				/>
				<CustomModelInfoFields
					apiConfiguration={apiConfiguration}
					setApiConfigurationField={setApiConfigurationField}
				/>
			</div>
		</>
	)
}
