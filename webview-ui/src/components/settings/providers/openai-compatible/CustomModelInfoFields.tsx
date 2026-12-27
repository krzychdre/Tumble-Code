import type { ReactNode } from "react"
import { LabeledCheckbox } from "@src/components/ui/labeled-checkbox"

import { openAiModelInfoSaneDefaults } from "@tumble-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Button, Input, StandardTooltip } from "@src/components/ui"
import { useTextDraft } from "@src/components/ui/hooks"

import { type ProviderFormProps, useProviderField } from "../shared"

/** A price label with its info tooltip. */
const PriceLabel = ({ label, description }: { label: string; description: string }) => (
	<span className="flex items-center gap-1 mb-0.5">
		<span className="block font-medium mb-1">{label}</span>
		<StandardTooltip content={description}>
			<i className="codicon codicon-info text-vscode-descriptionForeground text-xs" aria-hidden="true" />
		</StandardTooltip>
	</span>
)

type ModelInfoNumberFieldProps = {
	/** Shown above the field, inside its label. */
	label: ReactNode
	value: string
	placeholder: string
	/** Receives the typed text: on every keystroke, or once when the field is left with `saveOnLeave`. */
	onText: (text: string) => void
	saveOnLeave?: boolean
}

/** A number of the custom model info, typed as text: the typed text stays shown until the stored value changes. */
const ModelInfoNumberField = ({
	label,
	value,
	placeholder,
	onText,
	saveOnLeave = false,
}: ModelInfoNumberFieldProps) => {
	const draft = useTextDraft(value, saveOnLeave ? onText : undefined)
	return (
		<label className="block w-full leading-[normal]">
			{label}
			<Input
				type="text"
				placeholder={placeholder}
				{...draft}
				onChange={(e) => {
					draft.onChange(e)
					if (!saveOnLeave) onText(e.target.value)
				}}
			/>
		</label>
	)
}

/** The image limits of the custom model info, shown while it takes images; an empty field leaves the limit unset. */
const IMAGE_LIMIT_FIELDS = [
	{ key: "maxImageTokens", placeholder: "" },
	{ key: "imagePatchSize", placeholder: "28" },
	{ key: "maxImagesPerRequest", placeholder: "" },
] as const

export const CustomModelInfoFields = ({ apiConfiguration, setApiConfigurationField }: ProviderFormProps) => {
	const { t } = useAppTranslation()
	const handleInputChange = useProviderField(setApiConfigurationField)

	return (
		<>
			<div>
				<ModelInfoNumberField
					label={
						<span className="block font-medium mb-1">
							{t("settings:providers.customModel.maxTokens.label")}
						</span>
					}
					value={
						apiConfiguration?.openAiCustomModelInfo?.maxTokens?.toString() ||
						openAiModelInfoSaneDefaults.maxTokens?.toString() ||
						""
					}
					placeholder={t("settings:placeholders.numbers.maxTokens")}
					onText={(text) => {
						const value = parseInt(text)
						setApiConfigurationField("openAiCustomModelInfo", {
							...(apiConfiguration?.openAiCustomModelInfo || openAiModelInfoSaneDefaults),
							maxTokens: isNaN(value) ? undefined : value,
						})
					}}
				/>
				<div className="text-sm text-vscode-descriptionForeground">
					{t("settings:providers.customModel.maxTokens.description")}
				</div>
			</div>

			<div>
				<ModelInfoNumberField
					label={
						<span className="block font-medium mb-1">
							{t("settings:providers.customModel.contextWindow.label")}
						</span>
					}
					value={
						apiConfiguration?.openAiCustomModelInfo?.contextWindow?.toString() ||
						openAiModelInfoSaneDefaults.contextWindow?.toString() ||
						""
					}
					placeholder={t("settings:placeholders.numbers.contextWindow")}
					onText={(text) => {
						const parsed = parseInt(text)
						setApiConfigurationField("openAiCustomModelInfo", {
							...(apiConfiguration?.openAiCustomModelInfo || openAiModelInfoSaneDefaults),
							contextWindow: isNaN(parsed) ? openAiModelInfoSaneDefaults.contextWindow : parsed,
						})
					}}
				/>
				<div className="text-sm text-vscode-descriptionForeground">
					{t("settings:providers.customModel.contextWindow.description")}
				</div>
			</div>

			<div>
				<div className="flex items-center gap-1">
					<LabeledCheckbox
						checked={
							apiConfiguration?.openAiCustomModelInfo?.supportsImages ??
							openAiModelInfoSaneDefaults.supportsImages
						}
						onCheckedChange={handleInputChange("openAiCustomModelInfo", (checked) => {
							return {
								...(apiConfiguration?.openAiCustomModelInfo || openAiModelInfoSaneDefaults),
								supportsImages: checked,
							}
						})}>
						<span className="font-medium">{t("settings:providers.customModel.imageSupport.label")}</span>
					</LabeledCheckbox>
					<StandardTooltip content={t("settings:providers.customModel.imageSupport.description")}>
						<i
							className="codicon codicon-info text-vscode-descriptionForeground text-xs"
							aria-hidden="true"
						/>
					</StandardTooltip>
				</div>
				<div className="text-sm text-vscode-descriptionForeground pt-1">
					{t("settings:providers.customModel.imageSupport.description")}
				</div>
			</div>

			{(apiConfiguration?.openAiCustomModelInfo?.supportsImages ?? openAiModelInfoSaneDefaults.supportsImages) &&
				IMAGE_LIMIT_FIELDS.map(({ key, placeholder }) => (
					<div key={key}>
						<ModelInfoNumberField
							label={
								<span className="block font-medium mb-1">
									{t(`settings:providers.customModel.imageLimits.${key}.label`)}
								</span>
							}
							value={apiConfiguration?.openAiCustomModelInfo?.[key]?.toString() ?? ""}
							placeholder={placeholder}
							onText={(text) => {
								const parsed = parseInt(text)
								setApiConfigurationField("openAiCustomModelInfo", {
									...(apiConfiguration?.openAiCustomModelInfo || openAiModelInfoSaneDefaults),
									[key]: parsed > 0 ? parsed : undefined,
								})
							}}
						/>
						<div className="text-sm text-vscode-descriptionForeground">
							{t(`settings:providers.customModel.imageLimits.${key}.description`)}
						</div>
					</div>
				))}

			<div>
				<div className="flex items-center gap-1">
					<LabeledCheckbox
						checked={apiConfiguration?.openAiCustomModelInfo?.supportsPromptCache ?? false}
						onCheckedChange={handleInputChange("openAiCustomModelInfo", (checked) => {
							return {
								...(apiConfiguration?.openAiCustomModelInfo || openAiModelInfoSaneDefaults),
								supportsPromptCache: checked,
							}
						})}>
						<span className="font-medium">{t("settings:providers.customModel.promptCache.label")}</span>
					</LabeledCheckbox>
					<StandardTooltip content={t("settings:providers.customModel.promptCache.description")}>
						<i
							className="codicon codicon-info text-vscode-descriptionForeground text-xs"
							aria-hidden="true"
						/>
					</StandardTooltip>
				</div>
				<div className="text-sm text-vscode-descriptionForeground pt-1">
					{t("settings:providers.customModel.promptCache.description")}
				</div>
			</div>

			<div>
				<ModelInfoNumberField
					label={
						<PriceLabel
							label={t("settings:providers.customModel.pricing.input.label")}
							description={t("settings:providers.customModel.pricing.input.description")}
						/>
					}
					value={
						apiConfiguration?.openAiCustomModelInfo?.inputPrice?.toString() ??
						openAiModelInfoSaneDefaults.inputPrice?.toString() ??
						""
					}
					placeholder={t("settings:placeholders.numbers.inputPrice")}
					saveOnLeave
					onText={(text) => {
						const parsed = parseFloat(text)
						setApiConfigurationField("openAiCustomModelInfo", {
							...(apiConfiguration?.openAiCustomModelInfo ?? openAiModelInfoSaneDefaults),
							inputPrice: isNaN(parsed) ? openAiModelInfoSaneDefaults.inputPrice : parsed,
						})
					}}
				/>
			</div>

			<div>
				<ModelInfoNumberField
					label={
						<PriceLabel
							label={t("settings:providers.customModel.pricing.output.label")}
							description={t("settings:providers.customModel.pricing.output.description")}
						/>
					}
					value={
						apiConfiguration?.openAiCustomModelInfo?.outputPrice?.toString() ||
						openAiModelInfoSaneDefaults.outputPrice?.toString() ||
						""
					}
					placeholder={t("settings:placeholders.numbers.outputPrice")}
					saveOnLeave
					onText={(text) => {
						const parsed = parseFloat(text)
						setApiConfigurationField("openAiCustomModelInfo", {
							...(apiConfiguration?.openAiCustomModelInfo || openAiModelInfoSaneDefaults),
							outputPrice: isNaN(parsed) ? openAiModelInfoSaneDefaults.outputPrice : parsed,
						})
					}}
				/>
			</div>

			{apiConfiguration?.openAiCustomModelInfo?.supportsPromptCache && (
				<>
					<div>
						<ModelInfoNumberField
							label={
								<PriceLabel
									label={t("settings:providers.customModel.pricing.cacheReads.label")}
									description={t("settings:providers.customModel.pricing.cacheReads.description")}
								/>
							}
							value={apiConfiguration?.openAiCustomModelInfo?.cacheReadsPrice?.toString() ?? "0"}
							placeholder={t("settings:placeholders.numbers.inputPrice")}
							saveOnLeave
							onText={(text) => {
								const parsed = parseFloat(text)
								setApiConfigurationField("openAiCustomModelInfo", {
									...(apiConfiguration?.openAiCustomModelInfo ?? openAiModelInfoSaneDefaults),
									cacheReadsPrice: isNaN(parsed) ? 0 : parsed,
								})
							}}
						/>
					</div>
					<div>
						<ModelInfoNumberField
							label={
								<PriceLabel
									label={t("settings:providers.customModel.pricing.cacheWrites.label")}
									description={t("settings:providers.customModel.pricing.cacheWrites.description")}
								/>
							}
							value={apiConfiguration?.openAiCustomModelInfo?.cacheWritesPrice?.toString() ?? "0"}
							placeholder={t("settings:placeholders.numbers.cacheWritePrice")}
							saveOnLeave
							onText={(text) => {
								const parsed = parseFloat(text)
								setApiConfigurationField("openAiCustomModelInfo", {
									...(apiConfiguration?.openAiCustomModelInfo ?? openAiModelInfoSaneDefaults),
									cacheWritesPrice: isNaN(parsed) ? 0 : parsed,
								})
							}}
						/>
					</div>
				</>
			)}

			<Button
				variant="secondary"
				onClick={() => setApiConfigurationField("openAiCustomModelInfo", openAiModelInfoSaneDefaults)}>
				{t("settings:providers.customModel.resetDefaults")}
			</Button>
		</>
	)
}
