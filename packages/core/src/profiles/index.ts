import { z } from "zod"

import {
	classifyProvider,
	createKnownPersistedProviderProfile,
	migrateRemovedProviderSettings,
	opaqueProviderProfileSchema,
	profileCredentialKeys,
	providerProfileToLegacySettings,
	providerSettingsWithIdSchema,
	SECRET_STATE_KEYS,
	type PersistedProviderProfile,
	type ProviderProfilesData,
	type ProviderSettingsWithId,
} from "@tumble-code/types"

/**
 * The `profiles` section of ~/.roo/settings.json: the one store of provider
 * profiles that the extension and the CLI both read and write. A profile is
 * written flat, with the fields the settings view edits and its API keys, and
 * a mode names its profile by name. ProviderSettingsManager keeps profiles in
 * the stored (v2) form with their keys apart, by profile id; this module
 * converts between the two.
 */

export const profilesSectionSchema = z.object({
	/** The name of the active profile. */
	current: z.string(),
	/** Mode slug to the name of its profile. */
	modes: z.record(z.string(), z.string()).optional(),
	/** Profile name to its flat settings, keys included. A profile without `id` takes its name as id. */
	list: z.record(z.string(), z.record(z.string(), z.unknown())),
	/** Ids of the profiles that an organization's cloud settings manage. */
	cloudProfileIds: z.array(z.string()).optional(),
})

export type ProfilesSection = z.infer<typeof profilesSectionSchema>

/** API keys by profile id, as the manager keeps them. */
export type ProfileSecrets = Record<string, Record<string, unknown>>

/** Entries of the section that could not be read, as written, so a write keeps them. */
export interface SkippedEntries {
	list: Record<string, Record<string, unknown>>
	modes: Record<string, string>
}

export interface ReadProfiles {
	data: ProviderProfilesData
	secrets: ProfileSecrets
	skipped: SkippedEntries
	/** One line per skipped entry, naming it and what is wrong. */
	problems: string[]
}

/** A flat profile in the stored form, without its keys: typed for a known provider, opaque otherwise. */
export function toPersistedProfile(profile: ProviderSettingsWithId): PersistedProviderProfile {
	const plaintext: Record<string, unknown> = { ...profile }
	for (const key of SECRET_STATE_KEYS) delete plaintext[key]

	const classification = classifyProvider(profile.apiProvider)
	if (classification === "retired" || classification === "unknown") {
		// Retired and unknown providers keep every field, including ones this version does not know.
		const { id, ...payload } = plaintext
		return opaqueProviderProfileSchema.parse({
			id,
			provider: { providerId: profile.apiProvider ?? "unknown", opaqueLegacyPayload: structuredClone(payload) },
		})
	}

	return createKnownPersistedProviderProfile(plaintext as ProviderSettingsWithId)
}

/** A stored profile with its keys, flat, as the settings view and the section hold it. */
export function toFlatProfile(
	profile: PersistedProviderProfile,
	secrets: Record<string, unknown> | undefined,
): ProviderSettingsWithId {
	const settings =
		"config" in profile.provider
			? providerProfileToLegacySettings(profile)
			: structuredClone(profile.provider.opaqueLegacyPayload)
	return { id: profile.id, ...settings, ...secrets } as ProviderSettingsWithId
}

/**
 * Checks a hand-written profile of a known provider against the settings
 * schema, so a misspelled or foreign key is reported instead of dropped.
 * Returns the problem, or undefined when the profile is fine.
 */
function problemOf(entry: Record<string, unknown>): string | undefined {
	const classification = classifyProvider(entry.apiProvider)
	if (classification === "retired" || classification === "unknown") {
		return undefined
	}

	const result = providerSettingsWithIdSchema.strict().safeParse(migrateRemovedProviderSettings(entry))
	return result.success
		? undefined
		: result.error.issues
				.map((issue) =>
					issue.code === "unrecognized_keys"
						? `unknown ${issue.keys.length === 1 ? "key" : "keys"} ${issue.keys.join(", ")}`
						: `${issue.path.join(".")}: ${issue.message}`,
				)
				.join("; ")
}

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
	if (key === "__proto__") {
		Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
	} else {
		target[key] = value
	}
}

/** The section in the manager's form. A profile or mode binding that cannot be read is skipped and reported. */
export function readProfilesSection(section: ProfilesSection): ReadProfiles {
	const apiConfigs: Record<string, PersistedProviderProfile> = Object.create(null)
	const secrets: ProfileSecrets = Object.create(null)
	const skipped: SkippedEntries = { list: Object.create(null), modes: Object.create(null) }
	const problems: string[] = []
	// Keys are kept by id: a second profile with an id would share the first one's keys.
	const nameOfId = new Map<string, string>()

	for (const [name, entry] of Object.entries(section.list)) {
		const id = typeof entry.id === "string" ? entry.id : name
		const problem =
			problemOf(entry) ??
			(nameOfId.has(id) ? `its id "${id}" is the id of profile "${nameOfId.get(id)}"` : undefined)
		if (problem) {
			setOwn(skipped.list, name, entry)
			problems.push(`profile "${name}": ${problem}`)
			continue
		}

		nameOfId.set(id, name)
		setOwn(apiConfigs, name, toPersistedProfile({ ...entry, id }))
		const profileSecrets = Object.fromEntries(
			profileCredentialKeys(entry.apiProvider)
				.filter((key) => Object.hasOwn(entry, key) && entry[key] !== undefined)
				.map((key) => [key, entry[key]]),
		)
		if (Object.keys(profileSecrets).length > 0) {
			setOwn(secrets, id, profileSecrets)
		}
	}

	const modeApiConfigs: Record<string, string> = Object.create(null)
	for (const [mode, name] of Object.entries(section.modes ?? {})) {
		const id = Object.hasOwn(apiConfigs, name) ? apiConfigs[name]?.id : undefined
		if (id) {
			setOwn(modeApiConfigs, mode, id)
			continue
		}

		setOwn(skipped.modes, mode, name)
		problems.push(
			Object.hasOwn(skipped.list, name)
				? `mode "${mode}": its profile "${name}" is skipped`
				: `mode "${mode}": no profile named "${name}"`,
		)
	}

	return {
		data: {
			currentApiConfigName: section.current,
			apiConfigs,
			modeApiConfigs,
			...(section.cloudProfileIds ? { cloudProfileIds: section.cloudProfileIds } : {}),
		},
		secrets,
		skipped,
		problems,
	}
}

/**
 * The section for the manager's profiles and keys. Skipped entries are written
 * back as they were, unless a profile of that name or a binding of that mode
 * replaced them. A binding to a profile id that no longer exists is dropped.
 */
export function writeProfilesSection(
	data: ProviderProfilesData,
	secrets: ProfileSecrets,
	skipped: SkippedEntries,
): ProfilesSection {
	const list: ProfilesSection["list"] = Object.create(null)
	const nameOfId = new Map<string, string>()
	for (const [name, profile] of Object.entries(data.apiConfigs)) {
		const profileSecrets = profile.id && Object.hasOwn(secrets, profile.id) ? secrets[profile.id] : undefined
		const { id, ...settings } = toFlatProfile(profile, profileSecrets)
		setOwn(list, name, { ...settings, id })
		if (id) {
			nameOfId.set(id, name)
		}
	}
	for (const [name, entry] of Object.entries(skipped.list)) {
		if (!Object.hasOwn(list, name)) {
			setOwn(list, name, entry)
		}
	}

	const modes: Record<string, string> = Object.create(null)
	for (const [mode, id] of Object.entries(data.modeApiConfigs ?? {})) {
		const name = nameOfId.get(id)
		if (name) {
			setOwn(modes, mode, name)
		}
	}
	for (const [mode, name] of Object.entries(skipped.modes)) {
		if (!Object.hasOwn(modes, mode)) {
			setOwn(modes, mode, name)
		}
	}

	return {
		current: data.currentApiConfigName,
		modes,
		list,
		...(data.cloudProfileIds ? { cloudProfileIds: data.cloudProfileIds } : {}),
	}
}

/**
 * The file's profiles with those moved from VS Code's secret storage added. A
 * moved profile whose name or id the file has already, and a binding of a mode
 * the file binds already, stay as the file has them; the current profile is
 * the file's.
 */
export function addMovedProfiles(
	read: ReadProfiles,
	moved: { data: ProviderProfilesData; secrets: ProfileSecrets },
): ReadProfiles {
	const data = structuredClone(read.data)
	const secrets = structuredClone(read.secrets)
	const modeApiConfigs = (data.modeApiConfigs ??= Object.create(null))
	const ids = new Set(Object.values(data.apiConfigs).map((profile) => profile.id))

	for (const [name, profile] of Object.entries(moved.data.apiConfigs)) {
		if (Object.hasOwn(data.apiConfigs, name) || Object.hasOwn(read.skipped.list, name) || ids.has(profile.id)) {
			continue
		}
		setOwn(data.apiConfigs, name, profile)
		ids.add(profile.id)
		const profileSecrets =
			profile.id && Object.hasOwn(moved.secrets, profile.id) ? moved.secrets[profile.id] : undefined
		if (profileSecrets) {
			setOwn(secrets, profile.id!, profileSecrets)
		}
	}

	for (const [mode, id] of Object.entries(moved.data.modeApiConfigs ?? {})) {
		if (!Object.hasOwn(modeApiConfigs, mode) && !Object.hasOwn(read.skipped.modes, mode) && ids.has(id)) {
			setOwn(modeApiConfigs, mode, id)
		}
	}

	return { ...read, data, secrets }
}
