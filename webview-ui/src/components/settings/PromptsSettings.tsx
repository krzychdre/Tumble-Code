import { useState, useEffect, FormEvent } from "react"

import { supportPrompt, SupportPromptType } from "@shared/support-prompt"

import { vscode } from "@src/utils/vscode"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionSelector } from "@src/context/ExtensionStateContext"
import {
	Button,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	StandardTooltip,
	LabeledCheckbox,
	Textarea,
} from "@src/components/ui"

import { SectionHeader } from "./SectionHeader"
import { Section } from "./Section"
import { SearchableSetting } from "./SearchableSetting"
import { SettingsCard, SettingsNested, checkboxDescription, settingDescription } from "./SettingsCard"
import { postImmediateSetting } from "./postImmediateSetting"
import { useSetting } from "./SettingsDraftContext"
import { SETTINGS_DEFAULTS, type ExtensionMessage } from "@tumble-code/types"
import { onExtensionMessage } from "@src/utils/extensionBus"

const PromptsSettings = () => {
	const { t } = useAppTranslation()
	const listApiConfigMeta = useExtensionSelector((s) => s.listApiConfigMeta)
	const liveEnhancementApiConfigId = useExtensionSelector((s) => s.enhancementApiConfigId)
	const setEnhancementApiConfigId = useExtensionSelector((s) => s.setEnhancementApiConfigId)
	const [enhancementApiConfigId, setDraftEnhancementApiConfigId] = useSetting("enhancementApiConfigId")

	useEffect(() => {
		setDraftEnhancementApiConfigId(liveEnhancementApiConfigId)
	}, [liveEnhancementApiConfigId, setDraftEnhancementApiConfigId])
	const [customSupportPromptsSetting, setCustomSupportPrompts] = useSetting("customSupportPrompts")
	const customSupportPrompts = customSupportPromptsSetting || {}
	const [draftIncludeTaskHistoryInEnhance, setIncludeTaskHistoryInEnhance] = useSetting("includeTaskHistoryInEnhance")

	const includeTaskHistoryInEnhance =
		draftIncludeTaskHistoryInEnhance ?? SETTINGS_DEFAULTS.includeTaskHistoryInEnhance

	const [testPrompt, setTestPrompt] = useState("")
	const [isEnhancing, setIsEnhancing] = useState(false)
	const [activeSupportOption, setActiveSupportOption] = useState<SupportPromptType>("ENHANCE")

	useEffect(() => {
		const handler = (message: ExtensionMessage) => {
			if (message.type === "enhancedPrompt") {
				if (message.text) {
					setTestPrompt(message.text)
				}
				setIsEnhancing(false)
			}
		}

		return onExtensionMessage("enhancedPrompt", handler)
	}, [])

	const updateSupportPrompt = (type: SupportPromptType, value: string | undefined) => {
		// Don't trim during editing to preserve intentional whitespace
		// Use nullish coalescing to preserve empty strings
		const finalValue = value ?? undefined

		const updatedPrompts = { ...customSupportPrompts }
		if (finalValue === undefined) {
			delete updatedPrompts[type]
		} else {
			updatedPrompts[type] = finalValue
		}
		setCustomSupportPrompts(updatedPrompts)
	}

	const handleSupportReset = (type: SupportPromptType) => {
		const updatedPrompts = { ...customSupportPrompts }
		delete updatedPrompts[type]
		setCustomSupportPrompts(updatedPrompts)
	}

	const getSupportPromptValue = (type: SupportPromptType): string => {
		return supportPrompt.get(customSupportPrompts, type)
	}

	const handleTestEnhancement = () => {
		if (!testPrompt.trim()) return

		setIsEnhancing(true)
		vscode.postMessage({
			type: "enhancePrompt",
			text: testPrompt,
		})
	}

	return (
		<div>
			<SectionHeader description={t("settings:prompts.description")}>
				{t("settings:sections.prompts")}
			</SectionHeader>

			<Section>
				<SettingsCard>
					<SearchableSetting
						settingId="prompts-support-prompt-select"
						section="prompts"
						label={t("settings:sections.prompts")}>
						<Select
							value={activeSupportOption}
							onValueChange={(type) => setActiveSupportOption(type as SupportPromptType)}>
							<SelectTrigger className="w-full" data-testid="support-prompt-select-trigger">
								<SelectValue placeholder={t("settings:common.select")} />
							</SelectTrigger>
							<SelectContent>
								{Object.keys(supportPrompt.default)
									.filter((type) => type !== "CONDENSE")
									.map((type) => (
										<SelectItem key={type} value={type} data-testid={`${type}-option`}>
											{t(`prompts:supportPrompts.types.${type}.label`)}
										</SelectItem>
									))}
							</SelectContent>
						</Select>
						<div className={settingDescription}>
							{t(`prompts:supportPrompts.types.${activeSupportOption}.description`)}
						</div>
					</SearchableSetting>

					<div key={activeSupportOption}>
						<div className="flex justify-between items-center mb-1">
							<label className="block font-medium">{t("prompts:supportPrompts.prompt")}</label>
							<StandardTooltip
								content={t("prompts:supportPrompts.resetPrompt", {
									promptType: activeSupportOption,
								})}>
								<Button
									aria-label={t("prompts:supportPrompts.resetPrompt", {
										promptType: activeSupportOption,
									})}
									variant="ghost"
									size="icon"
									onClick={() => handleSupportReset(activeSupportOption)}>
									<span className="codicon codicon-discard"></span>
								</Button>
							</StandardTooltip>
						</div>

						<Textarea
							value={getSupportPromptValue(activeSupportOption)}
							onChange={(e) => updateSupportPrompt(activeSupportOption, e.target.value)}
							rows={6}
							className="w-full resize-y"
						/>

						{activeSupportOption === "ENHANCE" && (
							<SettingsNested className="mt-block">
								<div>
									<label className="block font-medium mb-1">
										{t("prompts:supportPrompts.enhance.apiConfiguration")}
									</label>
									<Select
										value={enhancementApiConfigId || "-"}
										onValueChange={(value) => {
											const newConfigId = value === "-" ? "" : value
											setDraftEnhancementApiConfigId(newConfigId)
											setEnhancementApiConfigId(newConfigId)
											vscode.postMessage({
												type: "enhancementApiConfigId",
												text: newConfigId,
											})
										}}>
										<SelectTrigger data-testid="api-config-select" className="w-full">
											<SelectValue
												placeholder={t("prompts:supportPrompts.enhance.useCurrentConfig")}
											/>
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="-">
												{t("prompts:supportPrompts.enhance.useCurrentConfig")}
											</SelectItem>
											{(listApiConfigMeta || []).map((config) => (
												<SelectItem
													key={config.id}
													value={config.id}
													data-testid={`${config.id}-option`}>
													{config.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
									<div className={settingDescription}>
										{t("prompts:supportPrompts.enhance.apiConfigDescription")}
									</div>
								</div>

								<div>
									<LabeledCheckbox
										checked={includeTaskHistoryInEnhance}
										onChange={(e: Event | FormEvent<HTMLElement>) => {
											const target = ("target" in e ? e.target : null) as HTMLInputElement | null

											if (!target) {
												return
											}

											setIncludeTaskHistoryInEnhance(target.checked)
											postImmediateSetting("includeTaskHistoryInEnhance", target.checked)
										}}>
										<span className="font-medium">
											{t("prompts:supportPrompts.enhance.includeTaskHistory")}
										</span>
									</LabeledCheckbox>
									<div className={checkboxDescription}>
										{t("prompts:supportPrompts.enhance.includeTaskHistoryDescription")}
									</div>
								</div>

								<div>
									<label className="block font-medium mb-1">
										{t("prompts:supportPrompts.enhance.testEnhancement")}
									</label>
									<Textarea
										value={testPrompt}
										onChange={(e) => setTestPrompt(e.target.value)}
										placeholder={t("prompts:supportPrompts.enhance.testPromptPlaceholder")}
										rows={3}
										className="w-full resize-y"
										data-testid="test-prompt-textarea"
									/>
									<div className="mt-2 flex justify-start items-center gap-2">
										<Button
											variant="primary"
											onClick={handleTestEnhancement}
											disabled={isEnhancing}>
											{t("prompts:supportPrompts.enhance.previewButton")}
										</Button>
									</div>
								</div>
							</SettingsNested>
						)}
					</div>
				</SettingsCard>
			</Section>
		</div>
	)
}

export default PromptsSettings
