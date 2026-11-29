/*
Semantics for Reasoning Effort (ThinkingBudget)

Capability surface:
- modelInfo.supportsReasoningEffort: boolean | Array&lt;"disable" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"&gt;
  - true  → UI shows ["low","medium","high"]
  - array → UI shows exactly the provided values

Selection behavior:
- "disable":
  - Label: t("settings:providers.reasoningEffort.none")
  - set enableReasoningEffort = false
  - persist reasoningEffort = "disable"
  - request builders omit any reasoning parameter/body sections
- "none":
  - Label: t("settings:providers.reasoningEffort.none")
  - set enableReasoningEffort = true
  - persist reasoningEffort = "none"
  - request builders include reasoning with value "none"
- "minimal" | "low" | "medium" | "high" | "xhigh" | "max":
  - set enableReasoningEffort = true
  - persist the selected value
  - request builders include reasoning with the selected effort

Required:
- If modelInfo.requiredReasoningEffort is true, do not synthesize a "None" choice. Only show values from the capability.

Defaults (required or optional reasoning):
- If unset, use modelInfo.reasoningEffort when the model declares one; otherwise "medium" when
  reasoning is required and "disable" when it is optional.

Claude models (Anthropic, Vertex, Bedrock):
- A model whose thinking cannot be turned off (thinkingOff.type "unavailable") shows no toggle, only
  the effort select.
- A model with a thinking toggle (supportsReasoningBinary or supportsReasoningBudget) that also
  lists effort levels in supportsReasoningEffort gets a separate effort select next to the toggle.
- The select only writes reasoningEffort; it never touches enableReasoningEffort, and nothing is
  written back on render. Unset means "send no effort", which the API runs as the model default,
  so the model's reasoningEffort is shown preselected and marked as the default.
- A stored level the model does not list (carried over from another model) shows the default; the
  request builders drop it too (getAnthropicEffort).
- A model with effortRequiresReasoning (Claude on OpenRouter) sends the effort only with thinking on,
  so the select is hidden while the toggle is off.

Notes:
- Current selection is normalized to the capability: an unsupported persisted value is replaced by
  the default (or the first offered value), and the shown value is written back unless it is "disable".
- Both "disable" and "none" display as the "None" label per UX, but are wired differently as above.
- "minimal" uses t("settings:providers.reasoningEffort.minimal").
*/

import { useEffect } from "react"
import { LabeledCheckbox } from "@src/components/ui/labeled-checkbox"

import {
	type ProviderSettings,
	type ModelInfo,
	type ReasoningEffortExtended,
	reasoningEfforts,
} from "@tumble-code/types"

import {
	DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS,
	DEFAULT_HYBRID_REASONING_MODEL_THINKING_TOKENS,
	GEMINI_25_PRO_MIN_THINKING_TOKENS,
	getCatalogDefaultMaxTokens,
	getModelMaxOutputTokens,
} from "@tumble-code/core/browser"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Slider, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@src/components/ui"
import { useSelectedModel } from "@src/hooks/models/useSelectedModel"

interface ThinkingBudgetProps {
	apiConfiguration: ProviderSettings
	setApiConfigurationField: <K extends keyof ProviderSettings>(
		field: K,
		value: ProviderSettings[K],
		isUserAction?: boolean,
	) => void
	modelInfo?: ModelInfo
}

export const ThinkingBudget = ({ apiConfiguration, setApiConfigurationField, modelInfo }: ThinkingBudgetProps) => {
	const { t } = useAppTranslation()
	const { id: selectedModelId } = useSelectedModel(apiConfiguration)

	// Check if this is a Gemini 2.5 Pro model
	const isGemini25Pro = selectedModelId && selectedModelId.includes("gemini-2.5-pro")
	const minThinkingTokens = isGemini25Pro ? GEMINI_25_PRO_MIN_THINKING_TOKENS : 1024

	// Check model capabilities
	const isReasoningSupported = !!modelInfo && modelInfo.supportsReasoningBinary
	const isReasoningBudgetSupported = !!modelInfo && modelInfo.supportsReasoningBudget
	const isReasoningBudgetRequired = !!modelInfo && modelInfo.requiredReasoningBudget
	const isReasoningEffortSupported = !!modelInfo && modelInfo.supportsReasoningEffort
	// Models that advertise a user-configurable max output budget (e.g. Z.ai GLM) but do not
	// use the reasoning-budget slider. The reasoning-budget branch already renders its own
	// max-tokens control, so only surface this standalone slider when that branch is inactive.
	const isMaxTokensConfigurable = !!modelInfo && modelInfo.supportsMaxTokens && !isReasoningBudgetSupported

	// "disable" turns off reasoning entirely; "none" is a valid reasoning level.
	// Both display as "None" in the UI but behave differently.
	// Arrays from supportsReasoningEffort may include "disable" (e.g. Z.ai GLM), so the option
	// type is the full extended set plus "disable".
	type ReasoningEffortOption = ReasoningEffortExtended | "disable"
	const supports = modelInfo?.supportsReasoningEffort
	const baseAvailableOptions: ReadonlyArray<ReasoningEffortOption> =
		supports === true
			? (reasoningEfforts as readonly ReasoningEffortOption[])
			: Array.isArray(supports)
				? (supports as ReadonlyArray<ReasoningEffortOption>)
				: (reasoningEfforts as readonly ReasoningEffortOption[])

	// Add "disable" option only when:
	// 1. requiredReasoningEffort is not true, AND
	// 2. supportsReasoningEffort is boolean true (not an explicit array)
	// When the model provides an explicit array, respect those exact values.
	// Claude models: a thinking toggle plus an independent effort level (output_config.effort).
	const anthropicEffortLevels: ReadonlyArray<ReasoningEffortExtended> =
		Array.isArray(supports) && (isReasoningSupported || isReasoningBudgetSupported)
			? (supports.filter((level) => level !== "disable") as ReasoningEffortExtended[])
			: []
	const hasAnthropicEffort = anthropicEffortLevels.length > 0
	// The generic effort select below couples the level to enableReasoningEffort and writes the
	// shown value back; neither applies to the Claude effort select.
	const usesEffortSelect = !!isReasoningEffortSupported && !hasAnthropicEffort

	const shouldAutoAddDisable =
		!modelInfo?.requiredReasoningEffort && supports === true && !baseAvailableOptions.includes("disable")
	const availableOptions: ReadonlyArray<ReasoningEffortOption> = shouldAutoAddDisable
		? ["disable", ...baseAvailableOptions]
		: baseAvailableOptions

	// Default reasoning effort: the model's declared default whenever it has one (also for
	// optional reasoning, e.g. DeepSeek V4 declares "high"; the backend applies it too).
	// Without one, required reasoning falls back to "medium" and optional reasoning to "disable".
	const modelDefaultReasoningEffort = modelInfo?.reasoningEffort as ReasoningEffortExtended | undefined
	const defaultReasoningEffort: ReasoningEffortOption =
		modelDefaultReasoningEffort ?? (modelInfo?.requiredReasoningEffort ? "medium" : "disable")
	// Current reasoning effort from settings, or fall back to default.
	// Clamp it to availableOptions: a stored value the model does not offer (e.g. "xhigh" left
	// over after switching models) would render an empty Select trigger. Prefer the default,
	// then the first offered option.
	const storedReasoningEffort = apiConfiguration.reasoningEffort as ReasoningEffortOption | undefined
	const rawReasoningEffort: ReasoningEffortOption = storedReasoningEffort || defaultReasoningEffort
	const fallbackReasoningEffort: ReasoningEffortOption = availableOptions.includes(defaultReasoningEffort)
		? defaultReasoningEffort
		: (availableOptions[0] ?? rawReasoningEffort)
	const currentReasoningEffort: ReasoningEffortOption = availableOptions.includes(rawReasoningEffort)
		? rawReasoningEffort
		: fallbackReasoningEffort

	// Store the shown value when it differs from the stored one (unset, or a stale value the model
	// does not offer, which the backend would silently drop). "disable" needs no write: unset
	// already means "no reasoning" when the model declares no default.
	useEffect(() => {
		if (
			usesEffortSelect &&
			storedReasoningEffort !== currentReasoningEffort &&
			currentReasoningEffort !== "disable"
		) {
			setApiConfigurationField("reasoningEffort", currentReasoningEffort, false)
		}
	}, [usesEffortSelect, storedReasoningEffort, currentReasoningEffort, setApiConfigurationField])

	// Sync enableReasoningEffort based on selection
	// "disable" turns off reasoning; "none" is a valid level (reasoning enabled)
	useEffect(() => {
		if (!usesEffortSelect) return
		const shouldEnable = modelInfo?.requiredReasoningEffort || currentReasoningEffort !== "disable"
		if (shouldEnable && apiConfiguration.enableReasoningEffort !== true) {
			setApiConfigurationField("enableReasoningEffort", true, false)
		}
	}, [
		usesEffortSelect,
		modelInfo?.requiredReasoningEffort,
		currentReasoningEffort,
		apiConfiguration.enableReasoningEffort,
		setApiConfigurationField,
	])

	const enableReasoningEffort = apiConfiguration.enableReasoningEffort
	// The same default the request uses (getModelMaxOutputTokens with a budget).
	const customMaxOutputTokens =
		apiConfiguration.modelMaxTokens ||
		(modelInfo && getCatalogDefaultMaxTokens(modelInfo)) ||
		DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS
	const customMaxThinkingTokens =
		apiConfiguration.modelMaxThinkingTokens || DEFAULT_HYBRID_REASONING_MODEL_THINKING_TOKENS

	// Dynamically expand or shrink the max thinking budget based on the custom
	// max output tokens so that there's always a 20% buffer.
	const modelMaxThinkingTokens = modelInfo?.maxThinkingTokens
		? Math.min(modelInfo.maxThinkingTokens, Math.floor(0.8 * customMaxOutputTokens))
		: Math.floor(0.8 * customMaxOutputTokens)

	// If the custom max thinking tokens are going to exceed it's limit due
	// to the custom max output tokens being reduced then we need to shrink it
	// appropriately.
	useEffect(() => {
		if (isReasoningBudgetSupported && customMaxThinkingTokens > modelMaxThinkingTokens) {
			setApiConfigurationField("modelMaxThinkingTokens", modelMaxThinkingTokens, false)
		}
	}, [isReasoningBudgetSupported, customMaxThinkingTokens, modelMaxThinkingTokens, setApiConfigurationField])

	// Default max output budget for models that expose a standalone max-tokens slider.
	// When the user hasn't set an explicit `modelMaxTokens`, fall back to the same value
	// the runtime would use (the default output clamp) so behavior is unchanged.
	const defaultMaxOutputTokens =
		(isMaxTokensConfigurable && selectedModelId && modelInfo
			? getModelMaxOutputTokens({ modelId: selectedModelId, model: modelInfo, settings: apiConfiguration })
			: undefined) ??
		modelInfo?.maxTokens ??
		DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS
	const standaloneMaxOutputTokens = apiConfiguration.modelMaxTokens ?? defaultMaxOutputTokens

	if (!modelInfo) {
		return null
	}

	// Shared markup for the "Max Output Tokens" slider, reused by the standalone control
	// (supportsMaxTokens models) and the reasoning-budget branch below.
	const renderMaxTokensSlider = (min: number, max: number, value: number, testId?: string) => (
		<div className="flex flex-col gap-1" {...(testId ? { "data-testid": testId } : {})}>
			<div className="font-medium">{t("settings:thinkingBudget.maxTokens")}</div>
			<div className="flex items-center gap-1">
				<Slider
					min={min}
					max={max}
					step={1024}
					value={[value]}
					onValueChange={([newValue]) => setApiConfigurationField("modelMaxTokens", newValue)}
				/>
				<div className="w-12 text-sm text-center">{value}</div>
			</div>
		</div>
	)

	// Standalone max output tokens slider for models that advertise `supportsMaxTokens`
	// (e.g. Z.ai GLM) but do not surface the reasoning-budget control.
	const maxOutputTokensControl =
		isMaxTokensConfigurable && modelInfo.maxTokens
			? renderMaxTokensSlider(1024, modelInfo.maxTokens, standaloneMaxOutputTokens, "max-output-tokens")
			: null

	// Claude effort select: shown whether thinking is on or off, because effort also sets the
	// depth without thinking (and is the only depth control where thinking cannot be disabled),
	// except where the effort is sent only with thinking on.
	const anthropicDefaultEffort = anthropicEffortLevels.find((level) => level === modelInfo.reasoningEffort)
	const anthropicEffort =
		anthropicEffortLevels.find((level) => level === storedReasoningEffort) ?? anthropicDefaultEffort
	const anthropicEffortLabel = (level: ReasoningEffortExtended) =>
		level === anthropicDefaultEffort
			? t("settings:providers.reasoningEffort.modelDefault", {
					level: t(`settings:providers.reasoningEffort.${level}`),
				})
			: t(`settings:providers.reasoningEffort.${level}`)
	const showsAnthropicEffort = hasAnthropicEffort && (!modelInfo.effortRequiresReasoning || enableReasoningEffort)
	const anthropicEffortControl = showsAnthropicEffort ? (
		<div className="flex flex-col gap-1" data-testid="anthropic-reasoning-effort">
			<label className="block font-medium mb-1">{t("settings:providers.reasoningEffort.label")}</label>
			<Select
				value={anthropicEffort ?? ""}
				onValueChange={(value: ReasoningEffortExtended) => setApiConfigurationField("reasoningEffort", value)}>
				<SelectTrigger className="w-full">
					<SelectValue
						placeholder={
							anthropicEffort ? anthropicEffortLabel(anthropicEffort) : t("settings:common.select")
						}
					/>
				</SelectTrigger>
				<SelectContent>
					{anthropicEffortLevels.map((level) => (
						<SelectItem key={level} value={level}>
							{anthropicEffortLabel(level)}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<div className="text-sm text-vscode-descriptionForeground">
				{t("settings:providers.reasoningEffort.anthropicHint")}
			</div>
		</div>
	) : null

	// An unset toggle sends no `thinking`: a Claude model with an explicit off value (thinkingOff
	// disabled or between_tools) thinks by default then, the others do not.
	const thinksWhenUnset = modelInfo.thinkingOff !== undefined && modelInfo.thinkingOff.type !== "unavailable"

	// Models with supportsReasoningBinary (binary reasoning) show a simple on/off toggle, unless
	// thinking cannot be turned off there (Claude `thinkingOff: unavailable`): then only the effort.
	// A binary-reasoning model can still advertise `supportsMaxTokens`, so surface the
	// standalone max-output slider alongside the toggle when it applies.
	if (isReasoningSupported) {
		return (
			<>
				{maxOutputTokensControl}
				{modelInfo.thinkingOff?.type !== "unavailable" && (
					<div className="flex flex-col gap-1">
						<LabeledCheckbox
							checked={enableReasoningEffort ?? thinksWhenUnset}
							onCheckedChange={(checked: boolean) =>
								setApiConfigurationField("enableReasoningEffort", checked === true)
							}>
							{t("settings:providers.useReasoning")}
						</LabeledCheckbox>
					</div>
				)}
				{anthropicEffortControl}
			</>
		)
	}

	return isReasoningBudgetSupported && !!modelInfo.maxTokens ? (
		<>
			{!isReasoningBudgetRequired && (
				<div className="flex flex-col gap-1">
					<LabeledCheckbox
						checked={enableReasoningEffort}
						onCheckedChange={(checked: boolean) =>
							setApiConfigurationField("enableReasoningEffort", checked === true)
						}>
						{t("settings:providers.useReasoning")}
					</LabeledCheckbox>
				</div>
			)}
			{(isReasoningBudgetRequired || enableReasoningEffort) && (
				<>
					{renderMaxTokensSlider(
						8192,
						Math.max(
							modelInfo.maxTokens || 8192,
							customMaxOutputTokens,
							DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS,
						),
						customMaxOutputTokens,
					)}
					<div className="flex flex-col gap-1">
						<div className="font-medium">{t("settings:thinkingBudget.maxThinkingTokens")}</div>
						<div className="flex items-center gap-1" data-testid="reasoning-budget">
							<Slider
								min={minThinkingTokens}
								max={modelMaxThinkingTokens}
								step={minThinkingTokens === 128 ? 128 : 1024}
								value={[customMaxThinkingTokens]}
								onValueChange={([value]) => setApiConfigurationField("modelMaxThinkingTokens", value)}
							/>
							<div className="w-12 text-sm text-center">{customMaxThinkingTokens}</div>
						</div>
					</div>
				</>
			)}
			{anthropicEffortControl}
		</>
	) : isReasoningEffortSupported ? (
		<>
			{maxOutputTokensControl}
			<div className="flex flex-col gap-1" data-testid="reasoning-effort">
				<div className="flex justify-between items-center">
					<label className="block font-medium mb-1">{t("settings:providers.reasoningEffort.label")}</label>
				</div>
				<Select
					value={currentReasoningEffort}
					onValueChange={(value: ReasoningEffortOption) => {
						// "disable" turns off reasoning entirely; "none" is a valid reasoning level
						if (value === "disable") {
							setApiConfigurationField("enableReasoningEffort", false)
							setApiConfigurationField("reasoningEffort", "disable")
						} else {
							// every other value, including "none", enables reasoning
							setApiConfigurationField("enableReasoningEffort", true)
							setApiConfigurationField("reasoningEffort", value)
						}
					}}>
					<SelectTrigger className="w-full">
						<SelectValue
							placeholder={
								currentReasoningEffort
									? currentReasoningEffort === "none" || currentReasoningEffort === "disable"
										? t("settings:providers.reasoningEffort.none")
										: t(`settings:providers.reasoningEffort.${currentReasoningEffort}`)
									: t("settings:common.select")
							}
						/>
					</SelectTrigger>
					<SelectContent>
						{availableOptions.map((value) => (
							<SelectItem key={value} value={value}>
								{value === "none" || value === "disable"
									? t("settings:providers.reasoningEffort.none")
									: t(`settings:providers.reasoningEffort.${value}`)}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
		</>
	) : (
		maxOutputTokensControl
	)
}
