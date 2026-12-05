import { z } from "zod"

import { reasoningEffortSettingSchema, verbosityLevelsSchema } from "./model.js"
import { codebaseIndexProviderSchema } from "./codebase-index.js"
import { activeProviderIdsForPublicApi, providerIdsForPublicApi, retiredProviderIds } from "./provider-registry.js"
import { getProviderModelDefinition, providerModelDefinitions } from "./provider-models.js"
import {
	type KnownProviderId,
	knownProviderIds,
	providerConfigSchemas,
	providerCredentialFields,
} from "./provider-config/index.js"

/**
 * constants
 */

export const DEFAULT_CONSECUTIVE_MISTAKE_LIMIT = 3

/**
 * InternalProvider
 *
 * Internal providers require internal VSCode API calls in order to get the
 * model list.
 */

export const internalProviders = ["vscode-lm"] as const

export type InternalProvider = (typeof internalProviders)[number]

export const isInternalProvider = (key: string): key is InternalProvider =>
	internalProviders.includes(key as InternalProvider)

/**
 * CustomProvider
 *
 * Custom providers are completely configurable within Roo Code settings.
 */

export const customProviders = ["openai"] as const

export type CustomProvider = (typeof customProviders)[number]

export const isCustomProvider = (key: string): key is CustomProvider => customProviders.includes(key as CustomProvider)

/**
 * FauxProvider
 *
 * Faux providers do not make external inference calls and therefore do not have
 * model lists.
 */

export const fauxProviders = ["fake-ai"] as const

export type FauxProvider = (typeof fauxProviders)[number]

export const isFauxProvider = (key: string): key is FauxProvider => fauxProviders.includes(key as FauxProvider)

/**
 * ProviderName
 */

export const providerNames = activeProviderIdsForPublicApi

export const providerNamesSchema = z.enum(providerNames)

export type ProviderName = z.infer<typeof providerNamesSchema>

export const isProviderName = (key: unknown): key is ProviderName =>
	typeof key === "string" && providerNames.includes(key as ProviderName)

/**
 * RetiredProviderName
 */

export const retiredProviderNames = retiredProviderIds

export const retiredProviderNamesSchema = z.enum(retiredProviderNames)

export type RetiredProviderName = z.infer<typeof retiredProviderNamesSchema>

export const isRetiredProvider = (value: string): value is RetiredProviderName =>
	retiredProviderNames.includes(value as RetiredProviderName)

export const providerNamesWithRetired = providerIdsForPublicApi

export const providerNamesWithRetiredSchema = z.union([providerNamesSchema, retiredProviderNamesSchema])

export type ProviderNameWithRetired = z.infer<typeof providerNamesWithRetiredSchema>

/**
 * ProviderSettingsEntry
 */

export const providerSettingsEntrySchema = z.object({
	id: z.string(),
	name: z.string(),
	apiProvider: providerNamesWithRetiredSchema.optional(),
	modelId: z.string().optional(),
})

export type ProviderSettingsEntry = z.infer<typeof providerSettingsEntrySchema>

/**
 * ProviderSettings
 */

const baseProviderSettingsSchema = z.object({
	includeMaxTokens: z.boolean().optional(),
	todoListEnabled: z.boolean().optional(),
	modelTemperature: z.number().nullish(),
	rateLimitSeconds: z.number().optional(),
	consecutiveMistakeLimit: z.number().min(0).optional(),
	// How many requests this provider and model take at once (a local server's
	// parallel slots, a plan's concurrency limit). Every request to the model in
	// the process counts and one over the limit waits (`limitModelRequests()` in
	// src/api/model-request-limiter.ts). It also caps the subagents: each one
	// running on this profile takes one slot, and the parent task takes one when
	// it runs on the same profile (`subagentSlotsForProfile()`). Unset means no
	// per-profile cap: only the global `parallelTasksMaxConcurrency` applies.
	maxConcurrentRequests: z.number().int().min(1).optional(),

	// Slim toolset: a profile-level switch that intersects the advertised tool
	// set down to a small, unambiguous allowlist. Small models pick the wrong
	// edit verb when six of them are offered; this is the per-profile answer.
	// Profiles follow modes through `modeApiConfigs`, so the restriction
	// recomputes on every mode switch without any persisted task state.
	// Plain optional booleans (never nullish) so profiles serialized with
	// exclude_none semantics simply omit them.
	slimToolset: z.boolean().optional(),
	// Whether the slim toolset also hides MCP tools. Only consulted while
	// `slimToolset` is on, where an undefined value means true (MCP schemas are
	// the single largest tool-prompt cost).
	slimHidesMcp: z.boolean().optional(),
	// Compact profile: one opt-in switch for small local models with a 32k-40k
	// context window (short system prompt, minimal tool set with simple
	// editing, shorter environment details, tighter output limits). Read it
	// only through `isCompactProfile()`, which treats anything but `true` as
	// off, so an absent or false value keeps every request byte-identical.
	// Supersedes `slimToolset` when both are on. Plain optional boolean (never
	// nullish), like the slim flags above.
	compactProfile: z.boolean().optional(),
	// Strict tools: send native function tools with `strict: true` and the
	// strict schema (every property required, no extra properties). Only an
	// explicit `true` turns it on (`isStrictTool()` in
	// src/api/transform/strict-json-schema.ts): weaker and local models fill in
	// parameters they should leave out under strict mode. Plain optional
	// boolean, like the flags above.
	strictTools: z.boolean().optional(),

	// Model reasoning.
	enableReasoningEffort: z.boolean().optional(),
	reasoningEffort: reasoningEffortSettingSchema.optional(),
	// Send `reasoning.mode: "pro"` to a model with `supportsReasoningModePro`. Only an explicit
	// `true` turns it on.
	reasoningModePro: z.boolean().optional(),
	modelMaxTokens: z.number().optional(),
	modelMaxThinkingTokens: z.number().optional(),

	// Model verbosity.
	verbosity: verbosityLevelsSchema.optional(),
})

/**
 * The legacy flat arm of one provider: the shared profile settings above, the
 * provider's persisted config (`providerConfigSchemas`, the one list of its
 * fields) and its credentials (`providerCredentialFields`). Credentials live in
 * the secret store, so they are the only provider fields the persisted config
 * deliberately leaves out.
 *
 * The arms, the discriminated union and the flat schema below are generated
 * from those two tables in `providerConfigSchemas` order, so adding a provider
 * does not touch this file. `provider-schema-derivation.spec.ts` pins the
 * result (keys, property order, field types).
 */
type CredentialShape<Fields extends readonly string[]> = { [Field in Fields[number]]: z.ZodOptional<z.ZodString> }

const credentialShape = <Fields extends readonly string[]>(fields: Fields) =>
	Object.fromEntries(fields.map((field) => [field, z.string().optional()])) as CredentialShape<Fields>

const legacyProviderArmShape = <K extends KnownProviderId>(providerId: K) => ({
	...baseProviderSettingsSchema.shape,
	...(providerConfigSchemas[providerId].shape as (typeof providerConfigSchemas)[K]["shape"]),
	...credentialShape(providerCredentialFields[providerId]),
})

const legacyProviderArm = <K extends KnownProviderId>(providerId: K) =>
	z.object({ ...legacyProviderArmShape(providerId), apiProvider: z.literal(providerId) })

type LegacyProviderArm = { [K in KnownProviderId]: ReturnType<typeof legacyProviderArm<K>> }[KnownProviderId]

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void
	? I
	: never

/** Every provider's arm fields in one shape; a field several providers share has the same schema in each. */
type LegacyProviderArmShapes = UnionToIntersection<
	{ [K in KnownProviderId]: ReturnType<typeof legacyProviderArmShape<K>> }[KnownProviderId]
>

const defaultSchema = z.object({
	apiProvider: z.undefined(),
})

export const providerSettingsSchemaDiscriminated = z.discriminatedUnion("apiProvider", [
	...(knownProviderIds.map(legacyProviderArm) as unknown as [LegacyProviderArm, ...LegacyProviderArm[]]),
	defaultSchema,
])

export const providerSettingsSchema = z.object({
	apiProvider: providerNamesWithRetiredSchema.optional(),
	...(Object.assign({}, ...knownProviderIds.map(legacyProviderArmShape)) as LegacyProviderArmShapes),
	...codebaseIndexProviderSchema.shape,
})

export type ProviderSettings = z.infer<typeof providerSettingsSchema>

/**
 * Whether a provider profile asked for the compact profile (small local models).
 *
 * The one way to read the flag: only an explicit `true` turns it on, so an
 * absent, false or malformed value keeps today's behaviour. Pass the settings of
 * the profile that serves the request: inside a task that is
 * `task.apiConfiguration` (the profile its API handler was built from), in a
 * provider handler `this.options`, never the globally active profile, which may
 * belong to another task. Structural on purpose, so a `ProviderSettings`, an
 * `ApiHandlerOptions`, the system-prompt settings or the tool-filter settings can
 * be passed as they are.
 */
export function isCompactProfile(settings?: { compactProfile?: boolean } | null): boolean {
	return settings?.compactProfile === true
}

export const providerSettingsWithIdSchema = providerSettingsSchema.extend({ id: z.string().optional() })

export type ProviderSettingsWithId = z.infer<typeof providerSettingsWithIdSchema>

export const PROVIDER_SETTINGS_KEYS = providerSettingsSchema.keyof().options

/**
 * ModelIdKey
 */

export const modelIdKeys = [
	"apiModelId",
	"openRouterModelId",
	"openAiModelId",
	"ollamaModelId",
	"lmStudioModelId",
	"lmStudioDraftModelId",
	"litellmModelId",
] as const satisfies readonly (keyof ProviderSettings)[]

export type ModelIdKey = (typeof modelIdKeys)[number]

export const getModelId = (settings: ProviderSettings): string | undefined => {
	const modelIdKey = modelIdKeys.find((key) => settings[key])
	return modelIdKey ? settings[modelIdKey] : undefined
}

/**
 * TypicalProvider
 */

export type TypicalProvider = Exclude<ProviderName, InternalProvider | CustomProvider | FauxProvider>

export const isTypicalProvider = (key: unknown): key is TypicalProvider =>
	isProviderName(key) && !isInternalProvider(key) && !isCustomProvider(key) && !isFauxProvider(key)

/**
 * The model-id settings field of every typical provider, derived from
 * `providerModelDefinitions` (the one place that names it).
 */
export const modelIdKeysByProvider = Object.fromEntries(
	Object.entries(providerModelDefinitions)
		.filter(([provider]) => isTypicalProvider(provider))
		.map(([provider, definition]) => [provider, definition.modelIdField]),
) as Record<TypicalProvider, ModelIdKey>

// Compile-time check: every typical provider stores its model id in a plain
// model-id field, so the cast above cannot hide a selector or a missing field.
const typicalProvidersHaveModelIdKeys: {
	[P in TypicalProvider]: (typeof providerModelDefinitions)[P]["modelIdField"]
} extends Record<TypicalProvider, ModelIdKey>
	? true
	: never = true
void typicalProvidersHaveModelIdKeys

/**
 * The settings field that holds the model id of `provider`, or `undefined` when
 * the provider has no plain model-id field (`vscode-lm` stores a selector,
 * `fake-ai` takes its model from the injected handler, retired and unknown
 * providers have none). It must match the field the provider's handler reads.
 */
export const getModelIdKeyForProvider = (provider: string | undefined): ModelIdKey | undefined => {
	const field = getProviderModelDefinition(provider)?.modelIdField

	return field && field !== "vsCodeLmModelSelector" ? field : undefined
}

/**
 * The model id of the profile's own provider. Unlike `getModelId`, which takes
 * the first non-empty model-id field, this ignores fields left over from other
 * providers.
 */
export const getProviderModelId = (settings: ProviderSettings): string | undefined => {
	const field = getProviderModelDefinition(settings.apiProvider)?.modelIdField

	if (field === "vsCodeLmModelSelector") {
		return settings.vsCodeLmModelSelector?.id
	}

	return field ? settings[field] : undefined
}

/**
 * ANTHROPIC_STYLE_PROVIDERS
 */

// Providers that use Anthropic-style API protocol.
export const ANTHROPIC_STYLE_PROVIDERS: ProviderName[] = ["anthropic", "bedrock", "minimax"]

export const getApiProtocol = (provider: ProviderName | undefined, modelId?: string): "anthropic" | "openai" => {
	if (provider && ANTHROPIC_STYLE_PROVIDERS.includes(provider)) {
		return "anthropic"
	}

	if (provider && provider === "vertex" && modelId && modelId.toLowerCase().includes("claude")) {
		return "anthropic"
	}

	return "openai"
}
