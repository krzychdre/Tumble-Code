import { useState, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react"
import { LabeledCheckbox } from "@src/components/ui/labeled-checkbox"

import {
	type ExtensionMessage,
	type ModelInfo,
	type ReasoningEffort,
	type OrganizationAllowList,
	type ProviderSettingsWithId,
	openAiModelInfoSaneDefaults,
} from "@tumble-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Button, StandardTooltip, Input } from "@src/components/ui"
import { useTextDraft } from "@src/components/ui/hooks"
import { useProviderModels } from "@src/hooks/models/useProviderModels"
import { vscode } from "@src/utils/vscode"

import { convertHeadersToObject } from "../utils/headers"
import { noTransform } from "../transforms"
import { ModelPicker } from "../ModelPicker"
import { ThinkingBudget } from "../ThinkingBudget"
import { type ProviderFormProps, useProviderField } from "./shared"
import { checkboxDescription } from "../SettingsCard"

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

/** Canonical key for comparing header maps regardless of key order or object identity. */
const serializeHeaders = (headers?: Record<string, string>): string =>
	JSON.stringify(Object.entries(headers || {}).sort(([a], [b]) => a.localeCompare(b)))

type ProbeStatus =
	| { kind: "idle" }
	| { kind: "probing" }
	| { kind: "detected"; details: string }
	| { kind: "noMetadata" }
	| { kind: "failed"; error: string }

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
	const openAiBaseUrl = apiConfiguration?.openAiBaseUrl
	const headersKey = serializeHeaders(apiConfiguration?.openAiHeaders)

	const [customHeaders, setCustomHeaders] = useState<[string, string][]>(() => {
		const headers = apiConfiguration?.openAiHeaders || {}
		return Object.entries(headers)
	})
	const headersDirtyRef = useRef(false)
	const prevProfileIdRef = useRef(profileId)
	const lastHeadersKeyRef = useRef(headersKey)

	const handleAddCustomHeader = useCallback(() => {
		headersDirtyRef.current = true
		// Only update the local state to show the new row in the UI.
		setCustomHeaders((prev) => [...prev, ["", ""]])
		// Do not update the main configuration yet, wait for user input.
	}, [])

	const handleUpdateHeaderKey = useCallback((index: number, newKey: string) => {
		headersDirtyRef.current = true
		setCustomHeaders((prev) => {
			const updated = [...prev]

			if (updated[index]) {
				updated[index] = [newKey, updated[index][1]]
			}

			return updated
		})
	}, [])

	const handleUpdateHeaderValue = useCallback((index: number, newValue: string) => {
		headersDirtyRef.current = true
		setCustomHeaders((prev) => {
			const updated = [...prev]

			if (updated[index]) {
				updated[index] = [updated[index][0], newValue]
			}

			return updated
		})
	}, [])

	const handleRemoveCustomHeader = useCallback((index: number) => {
		headersDirtyRef.current = true
		setCustomHeaders((prev) => prev.filter((_, i) => i !== index))
	}, [])

	// Sync local header rows when switching profiles or receiving external openAiHeaders updates.
	// Declared before the debounced flush effect so profile switches clear dirty state before it runs.
	useEffect(() => {
		const profileChanged = prevProfileIdRef.current !== profileId
		const headersChanged = lastHeadersKeyRef.current !== headersKey
		if (!profileChanged && !headersChanged) {
			return
		}

		prevProfileIdRef.current = profileId
		lastHeadersKeyRef.current = headersKey
		headersDirtyRef.current = false
		setCustomHeaders(Object.entries(apiConfiguration?.openAiHeaders || {}))
	}, [profileId, headersKey, apiConfiguration?.openAiHeaders])

	// Flush user-edited headers to the parent component's state after a short debounce.
	useEffect(() => {
		if (!headersDirtyRef.current) {
			return
		}

		const timer = setTimeout(() => {
			if (!headersDirtyRef.current) {
				return
			}
			const headerObject = convertHeadersToObject(customHeaders)
			lastHeadersKeyRef.current = serializeHeaders(headerObject)
			headersDirtyRef.current = false
			setApiConfigurationField("openAiHeaders", headerObject, false)
		}, 300)

		return () => clearTimeout(timer)
	}, [customHeaders, profileId, headersKey, setApiConfigurationField])

	const handleInputChange = useProviderField(setApiConfigurationField)

	const [probeStatus, setProbeStatus] = useState<ProbeStatus>({ kind: "idle" })
	const requestIdCounterRef = useRef(0)
	const activeProbeRequestIdRef = useRef<string | null>(null)
	const prevProbeScopeRef = useRef({ profileId, openAiBaseUrl })
	const openAiCustomModelInfoRef = useRef(apiConfiguration?.openAiCustomModelInfo)
	const openAiModelIdRef = useRef(apiConfiguration?.openAiModelId)

	useEffect(() => {
		openAiCustomModelInfoRef.current = apiConfiguration?.openAiCustomModelInfo
	}, [apiConfiguration?.openAiCustomModelInfo])

	useEffect(() => {
		openAiModelIdRef.current = apiConfiguration?.openAiModelId
	}, [apiConfiguration?.openAiModelId])

	useEffect(() => {
		const prev = prevProbeScopeRef.current
		if (prev.profileId === profileId && prev.openAiBaseUrl === openAiBaseUrl) {
			return
		}

		prevProbeScopeRef.current = { profileId, openAiBaseUrl }
		activeProbeRequestIdRef.current = null
		setProbeStatus({ kind: "idle" })
	}, [profileId, openAiBaseUrl])

	const handleDetectFromServer = () => {
		const baseUrl = apiConfiguration?.openAiBaseUrl?.trim()
		if (!baseUrl) {
			return
		}

		const requestId =
			typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
				? crypto.randomUUID()
				: `openai-probe-${Date.now()}-${++requestIdCounterRef.current}`

		activeProbeRequestIdRef.current = requestId
		setProbeStatus({ kind: "probing" })

		vscode.postMessage({
			type: "probeOpenAiCompatibleServer",
			openAiServerProbeRequest: {
				requestId,
				baseUrl,
				apiKey: apiConfiguration?.openAiApiKey,
				modelId: apiConfiguration?.openAiModelId,
				headers: convertHeadersToObject(customHeaders),
			},
		})
	}

	useEffect(() => {
		const handleMessage = (event: MessageEvent<ExtensionMessage>) => {
			const message = event.data
			if (message?.type !== "openAiCompatibleServerProbeResult") {
				return
			}

			const result = message.openAiServerProbeResult
			if (!result || !activeProbeRequestIdRef.current || result.requestId !== activeProbeRequestIdRef.current) {
				return
			}

			activeProbeRequestIdRef.current = null

			if (!result.ok) {
				setProbeStatus({ kind: "failed", error: result.error })
				return
			}

			const hasMetadata = result.contextWindow !== undefined || result.supportsImages !== undefined
			const detectedModelId = result.detectedModelId?.trim()
			const shouldApplyModelId = Boolean(detectedModelId) && !openAiModelIdRef.current?.trim()

			if (!hasMetadata && !shouldApplyModelId) {
				setProbeStatus({ kind: "noMetadata" })
				return
			}

			if (shouldApplyModelId && detectedModelId) {
				setApiConfigurationField("openAiModelId", detectedModelId)
			}

			if (hasMetadata) {
				const current = openAiCustomModelInfoRef.current || openAiModelInfoSaneDefaults
				setApiConfigurationField("openAiCustomModelInfo", {
					...current,
					...(result.contextWindow !== undefined ? { contextWindow: result.contextWindow } : {}),
					...(result.supportsImages !== undefined ? { supportsImages: result.supportsImages } : {}),
				})
			}

			const parts: string[] = []
			if (result.serverKind) {
				parts.push(result.serverKind)
			}
			if (shouldApplyModelId && detectedModelId) {
				parts.push(detectedModelId)
			}
			if (result.contextWindow !== undefined) {
				parts.push(`${result.contextWindow.toLocaleString()} ctx`)
			}
			if (result.supportsImages !== undefined) {
				parts.push(`vision: ${result.supportsImages ? "yes" : "no"}`)
			}

			setProbeStatus({ kind: "detected", details: parts.join(" · ") })
		}

		window.addEventListener("message", handleMessage)
		return () => {
			activeProbeRequestIdRef.current = null
			window.removeEventListener("message", handleMessage)
		}
	}, [setApiConfigurationField])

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
					checked={apiConfiguration?.includeMaxTokens ?? true}
					onCheckedChange={handleInputChange("includeMaxTokens", noTransform)}>
					{t("settings:includeMaxOutputTokens")}
				</LabeledCheckbox>
				<div className={checkboxDescription}>{t("settings:includeMaxOutputTokensDescription")}</div>
			</div>

			{/* Custom Headers UI */}
			<div className="mb-4">
				<div className="flex justify-between items-center mb-2">
					<label className="block font-medium">{t("settings:providers.customHeaders")}</label>
					<StandardTooltip content={t("settings:common.add")}>
						<Button aria-label={t("settings:common.add")} variant="icon" onClick={handleAddCustomHeader}>
							<span className="codicon codicon-add"></span>
						</Button>
					</StandardTooltip>
				</div>
				{!customHeaders.length ? (
					<div className="text-sm text-vscode-descriptionForeground">
						{t("settings:providers.noCustomHeaders")}
					</div>
				) : (
					customHeaders.map(([key, value], index) => (
						<div key={index} className="flex items-center mb-2">
							<Input
								value={key}
								className="flex-1 mr-2"
								placeholder={t("settings:providers.headerName")}
								onChange={(e) => handleUpdateHeaderKey(index, e.target.value)}
							/>
							<Input
								value={value}
								className="flex-1 mr-2"
								placeholder={t("settings:providers.headerValue")}
								onChange={(e) => handleUpdateHeaderValue(index, e.target.value)}
							/>
							<StandardTooltip content={t("settings:common.remove")}>
								<Button
									aria-label={t("settings:common.remove")}
									variant="icon"
									onClick={() => handleRemoveCustomHeader(index)}>
									<span className="codicon codicon-trash"></span>
								</Button>
							</StandardTooltip>
						</div>
					))
				)}
			</div>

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
							<span className="font-medium">
								{t("settings:providers.customModel.imageSupport.label")}
							</span>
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

				{(apiConfiguration?.openAiCustomModelInfo?.supportsImages ??
					openAiModelInfoSaneDefaults.supportsImages) &&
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
										description={t(
											"settings:providers.customModel.pricing.cacheWrites.description",
										)}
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
			</div>
		</>
	)
}
