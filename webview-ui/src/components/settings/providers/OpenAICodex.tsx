import React, { useEffect, useMemo, useState } from "react"

import { type ExtensionMessage, openAiCodexDefaultModelId, openAiCodexModels } from "@tumble-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Button } from "@src/components/ui"
import { vscode } from "@src/utils/vscode"
import { onExtensionMessage } from "@src/utils/extensionBus"

import { ModelPicker } from "../ModelPicker"
import { type ProviderFormProps } from "./shared"

const CHATGPT_USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage"

type OpenAICodexProps = ProviderFormProps & {
	simplifySettings?: boolean
	openAiCodexIsAuthenticated?: boolean
}

export const OpenAICodex: React.FC<OpenAICodexProps> = ({
	apiConfiguration,
	setApiConfigurationField,
	simplifySettings,
	openAiCodexIsAuthenticated = false,
}) => {
	const { t } = useAppTranslation()
	// The account's model ids; until they arrive (or when listing fails) the whole table.
	const [accountModelIds, setAccountModelIds] = useState<string[] | undefined>()

	useEffect(
		() =>
			onExtensionMessage("openAiCodexModels", (message: ExtensionMessage) => {
				setAccountModelIds(message.values?.modelIds)
			}),
		[],
	)

	useEffect(() => {
		if (openAiCodexIsAuthenticated) {
			vscode.postMessage({ type: "requestOpenAiCodexModels" })
		}
	}, [openAiCodexIsAuthenticated])

	const models = useMemo(
		() =>
			accountModelIds && accountModelIds.length > 0 && openAiCodexIsAuthenticated
				? Object.fromEntries(Object.entries(openAiCodexModels).filter(([id]) => accountModelIds.includes(id)))
				: openAiCodexModels,
		[accountModelIds, openAiCodexIsAuthenticated],
	)

	return (
		<div className="flex flex-col gap-4">
			{openAiCodexIsAuthenticated ? (
				<div className="flex items-center justify-between gap-2">
					<div className="text-sm">
						{t("settings:providers.openAiCodex.usingPlan")}{" "}
						<a href={CHATGPT_USAGE_SETTINGS_URL}>{t("settings:providers.openAiCodex.manageUsage")}</a>
					</div>
					<Button
						variant="secondary"
						size="sm"
						onClick={() => vscode.postMessage({ type: "openAiCodexSignOut" })}>
						{t("settings:providers.openAiCodex.signOutButton")}
					</Button>
				</div>
			) : (
				<div className="flex flex-col gap-2">
					<div className="text-sm text-vscode-descriptionForeground">
						{t("settings:providers.openAiCodex.planDescription")}
					</div>
					<Button
						variant="primary"
						onClick={() => vscode.postMessage({ type: "openAiCodexSignIn" })}
						className="w-fit">
						{t("settings:providers.openAiCodex.signInButton")}
					</Button>
				</div>
			)}

			<ModelPicker
				apiConfiguration={apiConfiguration}
				setApiConfigurationField={setApiConfigurationField}
				defaultModelId={openAiCodexDefaultModelId}
				models={models}
				modelIdKey="apiModelId"
				serviceName="OpenAI - ChatGPT Plus/Pro"
				serviceUrl="https://chatgpt.com"
				simplifySettings={simplifySettings}
				hidePricing
			/>
		</div>
	)
}
