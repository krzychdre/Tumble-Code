import * as React from "react"
import { FoldVertical } from "lucide-react"

import type { ProviderSettingsEntry } from "@tumble-code/types"

import { useAppTranslation } from "@/i18n/TranslationContext"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider } from "@/components/ui"

import { useSetting } from "./SettingsDraftContext"
import { postImmediateSetting } from "./postImmediateSetting"
import { SearchableSetting } from "./SearchableSetting"
import { SettingsNested, settingDescription } from "./SettingsCard"

const UNSET_PROFILE = "-"

export interface CondenseThresholdSectionProps {
	listApiConfigMeta: ProviderSettingsEntry[]
}

export function CondenseThresholdSection({ listApiConfigMeta }: CondenseThresholdSectionProps) {
	const { t } = useAppTranslation()
	const [autoCondenseContextPercent, setAutoCondenseContextPercent] = useSetting("autoCondenseContextPercent")
	const [autoCondenseContextApiConfigId, setAutoCondenseContextApiConfigId] = useSetting(
		"autoCondenseContextApiConfigId",
	)
	const [profileThresholds = {}, setProfileThresholds] = useSetting("profileThresholds")
	const [selectedThresholdProfile, setSelectedThresholdProfile] = React.useState<string>("default")

	const getCurrentThresholdValue = () => {
		if (selectedThresholdProfile === "default") {
			return autoCondenseContextPercent
		}
		const profileThreshold = profileThresholds[selectedThresholdProfile]
		if (profileThreshold === undefined || profileThreshold === -1) {
			return autoCondenseContextPercent
		}
		return profileThreshold
	}

	const handleThresholdChange = (value: number) => {
		if (selectedThresholdProfile === "default") {
			setAutoCondenseContextPercent(value)
			return
		}
		const newThresholds = {
			...profileThresholds,
			[selectedThresholdProfile]: value,
		}
		setProfileThresholds(newThresholds)
		postImmediateSetting("profileThresholds", newThresholds)
	}

	const formatThresholdDisplay = (profileThreshold: number | undefined): string => {
		if (profileThreshold === undefined) {
			return ""
		}
		if (profileThreshold === -1) {
			return ` ${t("settings:contextManagement.condensingThreshold.usesGlobal", {
				threshold: autoCondenseContextPercent,
			})}`
		}
		return ` (${profileThreshold}%)`
	}

	const currentThresholdValue = getCurrentThresholdValue()

	return (
		<SettingsNested>
			<div className="flex items-center gap-2 font-medium">
				<FoldVertical size={16} />
				<div>{t("settings:contextManagement.condensingThreshold.label")}</div>
			</div>
			<div>
				<Select
					value={selectedThresholdProfile || "default"}
					onValueChange={setSelectedThresholdProfile}
					data-testid="threshold-profile-select">
					<SelectTrigger className="w-full">
						<SelectValue placeholder={t("settings:contextManagement.condensingThreshold.selectProfile")} />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="default">
							{t("settings:contextManagement.condensingThreshold.defaultProfile")}
						</SelectItem>
						{listApiConfigMeta.map((config) => (
							<SelectItem key={config.id} value={config.id}>
								{config.name}
								{formatThresholdDisplay(profileThresholds[config.id])}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			{/* Threshold Slider */}
			<div>
				<div className="flex items-center gap-2">
					<Slider
						min={10}
						max={100}
						step={1}
						value={[currentThresholdValue]}
						onValueChange={([value]) => handleThresholdChange(value)}
						data-testid="condense-threshold-slider"
					/>
					<span className="w-20">{currentThresholdValue}%</span>
				</div>
				<div className={settingDescription}>
					{selectedThresholdProfile === "default"
						? t("settings:contextManagement.condensingThreshold.defaultDescription", {
								threshold: autoCondenseContextPercent,
							})
						: t("settings:contextManagement.condensingThreshold.profileDescription")}
				</div>
			</div>

			{/* Compaction API profile (background model with fallback) */}
			<SearchableSetting
				settingId="context-condense-profile"
				section="contextManagement"
				label={t("settings:contextManagement.condenseProfile.label")}>
				<label className="block font-medium mb-1">
					{t("settings:contextManagement.condenseProfile.label")}
				</label>
				<Select
					value={autoCondenseContextApiConfigId || UNSET_PROFILE}
					onValueChange={(value) => {
						// "" (not undefined) so Save clears the host's value.
						setAutoCondenseContextApiConfigId(value === UNSET_PROFILE ? "" : value)
					}}
					data-testid="condense-profile-select">
					<SelectTrigger className="w-full">
						<SelectValue placeholder={t("settings:contextManagement.condenseProfile.useCurrent")} />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={UNSET_PROFILE}>
							{t("settings:contextManagement.condenseProfile.useCurrent")}
						</SelectItem>
						{listApiConfigMeta.map((config) => (
							<SelectItem key={config.id} value={config.id}>
								{config.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<div className={settingDescription}>{t("settings:contextManagement.condenseProfile.description")}</div>
			</SearchableSetting>
		</SettingsNested>
	)
}
