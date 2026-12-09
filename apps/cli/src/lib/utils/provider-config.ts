/**
 * The provider settings a run starts with: a provider profile of
 * ~/.roo/settings.json, which the CLI shares with the VS Code extension, and
 * the session override the provider flags make of it.
 */

import { profilesSectionSchema, readProfilesSection, toFlatProfile, type ProfilesSection } from "@tumble-code/core"
import {
	apiKeyEnvVarFor,
	openAiModelInfoSaneDefaults,
	withApiKeyFromEnv,
	type ModelInfo,
	type ProviderSettings,
} from "@tumble-code/types"

import { getSettingsPath } from "@/lib/storage/settings.js"
import type { FlagOptions } from "@/types/types.js"

import {
	getApiKeyField,
	getBaseUrlField,
	getModelField,
	isAcceptedProvider,
	isSupportedProvider,
	providerRequiresApiKey,
	providerRequiresModelId,
	resolveProviderIdAlias,
	supportedProviders,
	type SupportedProvider,
} from "./provider-types.js"

/** A provider profile: its name and its flat settings, keys included. */
export interface Profile {
	name: string
	settings: ProviderSettings
}

export interface Profiles {
	list: Profile[]
	/** The name of the profile each bound mode runs, by mode slug. */
	modes: Record<string, string>
	/** The name of the profile a mode without its own runs. */
	current: string
	/** One line per entry the extension skips too, naming it and what is wrong. */
	problems: string[]
}

/** The `profiles` section of the settings file, read as the extension reads it. */
export function readProfiles(section: ProfilesSection | undefined): Profiles {
	if (!section) {
		return { list: [], modes: {}, current: "", problems: [] }
	}

	// The file is written by hand too: check the section's shape as the extension does.
	const { data, secrets, problems } = readProfilesSection(profilesSectionSchema.parse(section))
	const list = Object.entries(data.apiConfigs).map(([name, profile]) => {
		const { id: _id, ...settings } = toFlatProfile(profile, secrets[profile.id!])
		return { name, settings }
	})
	const nameOfId = new Map(Object.entries(data.apiConfigs).map(([name, profile]) => [profile.id, name]))
	const modes = Object.fromEntries(
		Object.entries(data.modeApiConfigs ?? {}).map(([mode, id]) => [mode, nameOfId.get(id)!]),
	)
	return { list, modes, current: data.currentApiConfigName, problems }
}

/** The profile `mode` starts on, as the extension picks it: the mode's own, else the current one. */
export function startProfile(profiles: Profiles, mode: string): Profile | undefined {
	const name = profiles.modes[mode] ?? profiles.current
	return profiles.list.find((profile) => profile.name === name)
}

/**
 * What keeps the CLI from running `settings`, checked before a session starts
 * on them and before /model switches to them: the lines to print (the first
 * says what is wrong), or undefined when they can run. `label` names where the
 * settings came from.
 */
export function findProfileProblem(settings: ProviderSettings, label: string): string[] | undefined {
	const provider = settings.apiProvider
	if (!provider || !isSupportedProvider(provider)) {
		return [
			`${label} runs provider ${provider ?? "(none)"}, which the CLI cannot run; it runs ${supportedProviders.join(", ")}.`,
			`Bind another profile to the mode in profiles.modes of ${getSettingsPath()}, or pass --provider.`,
		]
	}

	// The rule the settings UI validates profiles with. OAuth, local and
	// SDK-credential providers and Ollama, whose key is optional, run without one.
	if (providerRequiresApiKey(provider)) {
		const keyField = getApiKeyField(provider)!
		if (!(withApiKeyFromEnv(settings, process.env) as Record<string, unknown>)[keyField]) {
			const variable = apiKeyEnvVarFor(settings)
			return [
				`${label} has no API key for ${provider}.`,
				`Set ${keyField} in the profile in ${getSettingsPath()}${variable ? `, or set ${variable}` : ""}.`,
			]
		}
	}

	// openai, ollama and lmstudio have no default model; the settings UI requires one for them too.
	if (providerRequiresModelId(provider) && !(settings as Record<string, unknown>)[getModelField(provider)]) {
		return [
			`${label} names no model for ${provider}. Set ${getModelField(provider)} in the profile, or pass --model.`,
		]
	}

	return undefined
}

type ProviderFlags = Pick<FlagOptions, "provider" | "model" | "baseUrl" | "reasoningEffort">

/** The model info of a profile that runs the same OpenAI-compatible model on the same server. */
function findOpenAiModelInfo(profiles: Profile[], settings: Record<string, unknown>): ModelInfo | undefined {
	return (
		profiles.find(
			({ settings: other }) =>
				other.apiProvider === "openai" &&
				other.openAiModelId === settings.openAiModelId &&
				other.openAiBaseUrl === settings.openAiBaseUrl,
		)?.settings.openAiCustomModelInfo ?? undefined
	)
}

/**
 * The provider settings the flags make of the start profile's, for every mode
 * of the session, or undefined without provider flags. A flag that names
 * another provider than the profile's starts from that provider's defaults.
 * Throws with the message to print when the provider is unknown or has no
 * base-url field for --base-url.
 */
export function buildProviderOverride(
	flags: ProviderFlags,
	profile: ProviderSettings | undefined,
	profiles: Profile[],
): ProviderSettings | undefined {
	const { provider: providerFlag, model, baseUrl, reasoningEffort } = flags
	if ([providerFlag, model, baseUrl, reasoningEffort].every((flag) => flag === undefined)) {
		return undefined
	}

	const named = providerFlag ?? profile?.apiProvider
	if (!named) {
		throw new Error("No provider: pass --provider, or create a provider profile in the settings file.")
	}
	if (!isAcceptedProvider(named)) {
		throw new Error(`Invalid provider: ${named}; must be one of: ${supportedProviders.join(", ")}`)
	}

	const provider = resolveProviderIdAlias(named) as SupportedProvider
	const settings: Record<string, unknown> =
		profile?.apiProvider === provider ? { ...profile } : { apiProvider: provider }

	if (model) {
		const modelField = getModelField(provider)
		// The model info describes the profile's own model.
		if (provider === "openai" && settings[modelField] !== model) {
			delete settings.openAiCustomModelInfo
		}
		settings[modelField] = model
	}

	if (baseUrl) {
		const baseUrlField = getBaseUrlField(provider)
		if (!baseUrlField) {
			throw new Error(`Provider '${provider}' does not support a base URL`)
		}
		settings[baseUrlField] = baseUrl
	}

	if (provider === "openai" && !settings.openAiCustomModelInfo) {
		const info = findOpenAiModelInfo(profiles, settings)
		if (info) {
			settings.openAiCustomModelInfo = info
		}
	}

	if (reasoningEffort === "disabled") {
		settings.enableReasoningEffort = false
	} else if (reasoningEffort === "unspecified") {
		delete settings.enableReasoningEffort
		delete settings.reasoningEffort
	} else if (reasoningEffort) {
		settings.enableReasoningEffort = true
		settings.reasoningEffort = reasoningEffort
		// The openai handler sends an effort only when the model info takes one.
		if (provider === "openai") {
			settings.openAiCustomModelInfo = {
				...(settings.openAiCustomModelInfo ?? openAiModelInfoSaneDefaults),
				supportsReasoningEffort: true,
				reasoningEffort,
			}
		}
	}

	return settings as ProviderSettings
}

/**
 * Provider, model and reasoning effort as the extension currently holds them,
 * for display. The model is read from the active provider's own field: the
 * extension state can still carry another provider's model id (e.g. a stale
 * `apiModelId` next to the live `openAiModelId`).
 */
export function summarizeProviderSettings(
	settings: ProviderSettings | null | undefined,
): { provider: SupportedProvider; model?: string; reasoningEffort?: string } | undefined {
	const provider = settings?.apiProvider
	if (!settings || !provider || !isSupportedProvider(provider)) {
		return undefined
	}

	const model = settings[getModelField(provider) as keyof ProviderSettings]
	const reasoningEffort =
		settings.enableReasoningEffort === false
			? "disabled"
			: settings.enableReasoningEffort
				? settings.reasoningEffort
				: undefined

	return { provider, model: typeof model === "string" && model ? model : undefined, reasoningEffort }
}
