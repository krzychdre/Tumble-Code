import { randomUUID } from "node:crypto"
import fs from "fs/promises"
import * as vscode from "vscode"
import type { ExtensionContext } from "vscode"
import { z, ZodError } from "zod"
import deepEqual from "fast-deep-equal"
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser"

import {
	classifyProvider,
	createKnownPersistedProviderProfile,
	createProviderProfilesEnvelope,
	parseProviderProfilesEnvelope,
	providerProfileToLegacySettings,
	providerProfilesDataSchema,
	type OpaqueProviderProfile,
	type PersistedProviderProfile,
	type ProviderProfilesData,
	type ProviderProfilesEnvelope,
	type ProviderSettings,
	type ProviderSettingsWithId,
	profileCredentialKeys,
	providerSettingsWithIdSchema,
	isSecretStateKey,
	ProviderSettingsEntry,
	getModelId,
	type ProviderName,
	TelemetryEventName,
	readCliRuntimeEnv,
	sameKeyDestination,
} from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"
import {
	addMovedProfiles,
	profilesSectionSchema,
	readProfilesSection,
	toFlatProfile,
	toPersistedProfile,
	withLockedJsonTransaction,
	writeProfilesSection,
	type ProfileSecrets,
	type ReadProfiles,
	type SkippedEntries,
} from "@tumble-code/core"

import { Mode, modes } from "../../shared/modes"
import { resolveProviderModel } from "../../api"
import { logger } from "../../utils/logging"
import { SETTINGS_PATH } from "./profilesFile"

export interface SyncCloudProfilesResult {
	hasChanges: boolean
	activeProfileChanged: boolean
	activeProfileId: string
}

/** Profiles as `store()` and `import()` take them: each one stored (v2) or flat, converted per profile. */
export type ProviderProfilesInput = Pick<
	ProviderProfilesData,
	"currentApiConfigName" | "modeApiConfigs" | "cloudProfileIds"
> & {
	apiConfigs: Record<string, ProviderSettingsWithId | (PersistedProviderProfile & Partial<ProviderSettingsWithId>)>
}
export const providerProfilesSchema = providerProfilesDataSchema

/** One locked operation on the settings file (see `ProviderSettingsManager.lock`). */
interface ProfilesTransaction {
	/** The whole settings file as the operation read it; the other sections are written back as they were. */
	file: Record<string, unknown>
	/** The profiles section, once the operation needed it. */
	profiles?: ReadProfiles
	changed: boolean
	/** The profiles section is to be removed. */
	reset?: boolean
	/** The profiles from VS Code's secret storage are in `profiles`: once written, they never move again. */
	movedFromSecretStorage?: boolean
}

/** Set in VS Code's global state once this machine's secret-storage profiles are in the settings file. */
const MOVED_FLAG = "providerProfilesMovedToSettingsFile"

const NOTHING_SKIPPED: SkippedEntries = { list: {}, modes: {} }

async function readSettingsFile(): Promise<Record<string, unknown>> {
	let text: string
	try {
		text = await fs.readFile(SETTINGS_PATH, "utf-8")
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return {}
		}
		throw error
	}
	try {
		return JSON.parse(text)
	} catch {
		throw new Error(`${SETTINGS_PATH} is not valid JSON: ${jsonSyntaxError(text)}`)
	}
}

/** What is wrong with `text` and where, without quoting it: JSON.parse's message quotes the file, keys included. */
function jsonSyntaxError(text: string): string {
	const errors: ParseError[] = []
	parseJsonc(text, errors, { disallowComments: true, allowTrailingComma: false })
	const [first] = errors
	if (!first) {
		return "syntax error"
	}
	const lines = text.slice(0, first.offset).split("\n")
	return `${printParseErrorCode(first.error)} at line ${lines.length} column ${lines[lines.length - 1].length + 1}`
}

/** The keys VS Code kept by profile id; a record that is not a JSON object moves no keys. */
function parseLegacySecrets(value: string | undefined): ProfileSecrets {
	try {
		const parsed: unknown = value ? JSON.parse(value) : {}
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as ProfileSecrets) : {}
	} catch {
		return {}
	}
}

function fileAfter({ file, profiles, reset }: ProfilesTransaction): Record<string, unknown> {
	const { profiles: _, ...otherSections } = file
	return reset
		? otherSections
		: { ...file, profiles: writeProfilesSection(profiles!.data, profiles!.secrets, profiles!.skipped) }
}

/** The profiles section as a manager of this process last read or wrote it, as JSON. */
let lastProfilesSection: string | undefined
const storedProfilesListeners = new Set<() => void>()

/**
 * Calls `listener` when a manager of this process (each panel has one) reads
 * or writes a profiles section other than the one last seen: a write, or a
 * hand edit of the file found by the next read.
 */
export function onDidChangeStoredProfiles(listener: () => void): { dispose(): void } {
	storedProfilesListeners.add(listener)
	return { dispose: () => storedProfilesListeners.delete(listener) }
}

function noteProfilesSection(section: unknown) {
	const json = JSON.stringify(section)
	if (json === lastProfilesSection) {
		return
	}
	lastProfilesSection = json
	for (const listener of storedProfilesListeners) {
		listener()
	}
}

/** Problems shown in this process already: the file is read by every operation. */
const reportedProblems = new Set<string>()

function reportProblems(problems: string[]) {
	for (const problem of problems.filter((problem) => !reportedProblems.has(problem))) {
		reportedProblems.add(problem)
		const message = `${SETTINGS_PATH}: skipped ${problem}`
		logger.warn(`[ProviderSettingsManager] ${message}`)
		void vscode.window.showWarningMessage(message)
	}
}

export class ProviderSettingsManager {
	private static readonly SCOPE_PREFIX = "roo_cline_config_"
	private readonly defaultConfigId = this.generateId()

	private readonly defaultModeApiConfigs: Record<string, string> = Object.fromEntries(
		modes.map((mode) => [mode.slug, this.defaultConfigId]),
	)

	private readonly defaultProviderProfiles: ProviderProfilesData = {
		currentApiConfigName: "default",
		apiConfigs: {
			default: { id: this.defaultConfigId, provider: { providerId: "anthropic", config: {} } },
		},
		modeApiConfigs: this.defaultModeApiConfigs,
	}

	private readonly context: ExtensionContext

	constructor(context: ExtensionContext) {
		this.context = context

		// Not awaited: initialize() runs under the config lock, so every read or
		// write queues behind it.
		this.initialize().catch((error) => logger.error(error))
	}

	public generateId() {
		// CSPRNG id so profileId (which indexes stored secrets via
		// allSecrets[profileId]) is not predictable. Previously used
		// Math.random() — a non-cryptographic PRNG (CodeQL #9/#10).
		return randomUUID()
	}

	/** The operation that holds the lock: the settings file as it read it, and what it changed. */
	private transaction?: ProfilesTransaction

	// One operation at a time, in this instance (_lock) and in every process
	// that shares the settings file (the file lock). An operation reads the file
	// once and writes it once, at its end, only when it changed something and
	// did not fail.
	private _lock = Promise.resolve()
	private lock<T>(cb: () => Promise<T>) {
		const next = this._lock.then(() =>
			withLockedJsonTransaction(SETTINGS_PATH, SETTINGS_PATH, async (writeJson) => {
				const transaction: ProfilesTransaction = { file: await readSettingsFile(), changed: false }
				noteProfilesSection(transaction.file.profiles)
				this.transaction = transaction
				try {
					const result = await cb()
					const file = transaction.changed ? fileAfter(transaction) : transaction.file
					if (JSON.stringify(file) !== JSON.stringify(transaction.file)) {
						// The file holds API keys: only the user may read it.
						await writeJson(file, { prettyPrint: true, mode: 0o600 })
						noteProfilesSection(file.profiles)
					}
					if (transaction.movedFromSecretStorage) {
						await this.context.globalState.update(MOVED_FLAG, true)
					}
					return result
				} finally {
					this.transaction = undefined
				}
			}),
		)
		this._lock = next.catch(() => {
			// The caller gets `next`'s rejection; the chain itself must survive it.
		}) as Promise<void>
		return next
	}

	/** The profiles of the operation that holds the lock, read from the file on first use. */
	private async profilesOfTransaction(): Promise<ReadProfiles> {
		const transaction = this.transaction!
		transaction.profiles ??= await this.readProfilesFrom(transaction)
		return transaction.profiles
	}

	private async readProfilesFrom(transaction: ProfilesTransaction): Promise<ReadProfiles> {
		const section = transaction.file.profiles
		const read = section === undefined ? undefined : readProfilesSection(profilesSectionSchema.parse(section))
		if (read) {
			reportProblems(read.problems)
		}

		const moved = await this.readSecretStorageToMove()
		if (!moved) {
			return (
				read ?? {
					data: structuredClone(this.defaultProviderProfiles),
					secrets: {},
					skipped: NOTHING_SKIPPED,
					problems: [],
				}
			)
		}

		transaction.changed = true
		transaction.movedFromSecretStorage = true
		logger.info(
			`[ProviderSettingsManager] Moved the provider profiles from VS Code's secret storage to ${SETTINGS_PATH}`,
		)
		return read ? addMovedProfiles(read, moved) : { ...moved, skipped: NOTHING_SKIPPED, problems: [] }
	}

	/**
	 * The profiles and keys VS Code kept in its secret storage before they moved
	 * to the settings file, once per machine: `MOVED_FLAG` in VS Code's global
	 * state is set when they are in the file. The entries stay in the secret
	 * storage: under Remote-SSH the local and the remote host share it, and each
	 * host moves them into its own file. The file may already hold profiles (the
	 * CLI makes one from its old settings); the moved ones are added to them. In
	 * the CLI the storage is the shim's, not the user's, so it is not read.
	 */
	private async readSecretStorageToMove(): Promise<
		{ data: ProviderProfilesData; secrets: ProfileSecrets } | undefined
	> {
		if (readCliRuntimeEnv(process.env).isCliRuntime || this.context.globalState.get(MOVED_FLAG)) {
			return undefined
		}

		const content = await this.context.secrets.get(this.secretsKey)
		if (!content) {
			await this.context.globalState.update(MOVED_FLAG, true)
			return undefined
		}

		const { currentApiConfigName, apiConfigs, modeApiConfigs, cloudProfileIds } = parseProviderProfilesEnvelope(
			JSON.parse(content),
		).data
		const secrets = await this.context.secrets.get(this.profileSecretsKey)
		return {
			data: { currentApiConfigName, apiConfigs, modeApiConfigs, ...(cloudProfileIds ? { cloudProfileIds } : {}) },
			secrets: parseLegacySecrets(secrets),
		}
	}

	private isOpaqueProfile(profile: PersistedProviderProfile): profile is OpaqueProviderProfile {
		return !("config" in profile.provider)
	}

	private async toProviderSettings(profile: PersistedProviderProfile): Promise<ProviderSettingsWithId> {
		return toFlatProfile(profile, profile.id ? (await this.loadProfileSecrets())[profile.id] : undefined)
	}

	private get profileSecretsKey() {
		return `${ProviderSettingsManager.SCOPE_PREFIX}provider_profile_secrets_v2`
	}

	private async loadProfileSecrets(): Promise<ProfileSecrets> {
		return structuredClone((await this.profilesOfTransaction()).secrets)
	}

	private async storeProfileSecrets(value: ProfileSecrets): Promise<void> {
		;(await this.profilesOfTransaction()).secrets = value
		this.transaction!.changed = true
	}

	/** Stores the profile's own credentials, replacing what it held (see `profileCredentialKeys`). */
	private async updateProfileSecrets(profileId: string, config: ProviderSettingsWithId): Promise<void> {
		const allSecrets = await this.loadProfileSecrets()
		const hadProfileSecrets = profileId in allSecrets
		const profileSecrets = Object.fromEntries(
			profileCredentialKeys(config.apiProvider)
				.filter((key) => config[key] !== undefined)
				.map((key) => [key, config[key]]),
		)
		if (Object.keys(profileSecrets).length > 0) allSecrets[profileId] = profileSecrets
		else delete allSecrets[profileId]
		if (Object.keys(profileSecrets).length > 0 || hadProfileSecrets) await this.storeProfileSecrets(allSecrets)
	}

	private async deleteProfileSecrets(profileId: string): Promise<void> {
		const allSecrets = await this.loadProfileSecrets()
		if (!(profileId in allSecrets)) return
		delete allSecrets[profileId]
		await this.storeProfileSecrets(allSecrets)
	}

	/**
	 * Reads the store once, so a store this version cannot read (not the v2
	 * envelope) is reported at start-up. Nothing is written: a fresh install
	 * gets the default profile on its first save, and an unreadable store is
	 * left as it is.
	 */
	public async initialize() {
		try {
			await this.lock(() => this.load())
		} catch (error) {
			throw new Error(`Failed to initialize config: ${error}`)
		}
	}

	/**
	 * Clean model ID by removing prefix before "/"
	 */
	private cleanModelId(modelId: string | undefined): string | undefined {
		if (!modelId) return undefined

		// Check for "/" and take the part after it
		if (modelId.includes("/")) {
			return modelId.split("/").pop()
		}

		return modelId
	}

	/**
	 * List all available configs with metadata.
	 */
	public async listConfig(): Promise<ProviderSettingsEntry[]> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()

				return await Promise.all(
					Object.entries(providerProfiles.apiConfigs).map(async ([name, persistedProfile]) => {
						const apiConfig = await this.toProviderSettings(persistedProfile)
						return {
							name,
							id: persistedProfile.id || "",
							apiProvider: apiConfig.apiProvider as ProviderSettingsEntry["apiProvider"],
							...(getModelId(apiConfig) ? { modelId: this.cleanModelId(getModelId(apiConfig)) } : {}),
						}
					}),
				)
			})
		} catch (error) {
			throw new Error(`Failed to list configs: ${error}`)
		}
	}

	/**
	 * Save a config with the given name.
	 * Preserves the ID from the input 'config' object if it exists,
	 * otherwise generates a new one (for creation scenarios).
	 */
	public async saveConfig(name: string, config: ProviderSettingsWithId): Promise<string> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				// Preserve the existing ID if this is an update to an existing config.
				const existingId = providerProfiles.apiConfigs[name]?.id
				const id = config.id || existingId || this.generateId()

				providerProfiles.apiConfigs[name] = toPersistedProfile({ ...config, id })
				await this.store(providerProfiles)
				await this.updateProfileSecrets(id, config)
				return id
			})
		} catch (error) {
			throw new Error(`Failed to save config: ${error}`)
		}
	}

	public async getProfile(
		params: { name: string } | { id: string },
	): Promise<ProviderSettingsWithId & { name: string }> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				let name: string
				let providerSettings: PersistedProviderProfile

				if ("name" in params) {
					name = params.name

					if (!providerProfiles.apiConfigs[name]) {
						throw new Error(`Config with name '${name}' not found`)
					}

					providerSettings = providerProfiles.apiConfigs[name]
				} else {
					const id = params.id

					const entry = Object.entries(providerProfiles.apiConfigs).find(
						([_, apiConfig]) => apiConfig.id === id,
					)

					if (!entry) {
						throw new Error(`Config with ID '${id}' not found`)
					}

					name = entry[0]
					providerSettings = entry[1]
				}

				return { name, ...(await this.toProviderSettings(providerSettings)) }
			})
		} catch (error) {
			throw new Error(`Failed to get profile: ${error instanceof Error ? error.message : error}`)
		}
	}

	/**
	 * Activate a profile by name or ID.
	 */
	public async activateProfile(
		params: { name: string } | { id: string },
	): Promise<ProviderSettingsWithId & { name: string }> {
		const { name, ...providerSettings } = await this.getProfile(params)
		const classification = classifyProvider(providerSettings.apiProvider)
		if (classification === "retired" || classification === "unknown") {
			throw new Error(
				`Provider '${providerSettings.apiProvider ?? "unknown"}' is unavailable and cannot be activated.`,
			)
		}

		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				providerProfiles.currentApiConfigName = name
				await this.store(providerProfiles)
				return { name, ...providerSettings }
			})
		} catch (error) {
			throw new Error(`Failed to activate profile: ${error instanceof Error ? error.message : error}`)
		}
	}

	/**
	 * Delete a config by name.
	 */
	public async deleteConfig(name: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()

				if (!providerProfiles.apiConfigs[name]) {
					throw new Error(`Config '${name}' not found`)
				}

				if (Object.keys(providerProfiles.apiConfigs).length === 1) {
					throw new Error(`Cannot delete the last remaining configuration`)
				}

				const profileId = providerProfiles.apiConfigs[name].id
				delete providerProfiles.apiConfigs[name]
				await this.store(providerProfiles)
				if (profileId) await this.deleteProfileSecrets(profileId)
			})
		} catch (error) {
			throw new Error(`Failed to delete config: ${error}`)
		}
	}

	/** Gives a profile another name; its id, its keys and the modes bound to it stay. */
	public async renameConfig(oldName: string, newName: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				const profile = providerProfiles.apiConfigs[oldName]
				if (!profile) {
					throw new Error(`Config '${oldName}' not found`)
				}
				if (providerProfiles.apiConfigs[newName]) {
					throw new Error(`Config '${newName}' already exists`)
				}

				delete providerProfiles.apiConfigs[oldName]
				providerProfiles.apiConfigs[newName] = profile
				if (providerProfiles.currentApiConfigName === oldName) {
					providerProfiles.currentApiConfigName = newName
				}
				await this.store(providerProfiles)
			})
		} catch (error) {
			throw new Error(`Failed to rename config: ${error}`)
		}
	}

	/**
	 * Check if a config exists by name.
	 */
	public async hasConfig(name: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				return name in providerProfiles.apiConfigs
			})
		} catch (error) {
			throw new Error(`Failed to check config existence: ${error}`)
		}
	}

	/**
	 * Set the API config for a specific mode.
	 */
	public async setModeConfig(mode: Mode, configId: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				// Ensure the per-mode config map exists
				if (!providerProfiles.modeApiConfigs) {
					providerProfiles.modeApiConfigs = {}
				}
				// Assign the chosen config ID to this mode
				providerProfiles.modeApiConfigs[mode] = configId
				await this.store(providerProfiles)
			})
		} catch (error) {
			throw new Error(`Failed to set mode config: ${error}`)
		}
	}

	/**
	 * Set the API config for many modes at once.
	 *
	 * Used to fast-assign the active profile to all (or a chosen subset of)
	 * modes in a single store round-trip, instead of one lock+store per mode.
	 */
	public async setModeConfigs(modes: Mode[], configId: string) {
		if (modes.length === 0) {
			return
		}

		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				// Ensure the per-mode config map exists
				if (!providerProfiles.modeApiConfigs) {
					providerProfiles.modeApiConfigs = {}
				}
				// Assign the chosen config ID to every listed mode
				for (const mode of modes) {
					providerProfiles.modeApiConfigs[mode] = configId
				}
				await this.store(providerProfiles)
			})
		} catch (error) {
			throw new Error(`Failed to set mode configs: ${error}`)
		}
	}

	/**
	 * Get the API config ID for a specific mode.
	 */
	public async getModeConfigId(mode: Mode) {
		try {
			return await this.lock(async () => {
				const { modeApiConfigs } = await this.load()
				return modeApiConfigs?.[mode]
			})
		} catch (error) {
			throw new Error(`Failed to get mode config: ${error}`)
		}
	}

	/**
	 * The profile id bound to each mode.
	 */
	public async getModeConfigs(): Promise<Record<string, string>> {
		try {
			return await this.lock(async () => ({ ...(await this.load()).modeApiConfigs }))
		} catch (error) {
			throw new Error(`Failed to get mode configs: ${error}`)
		}
	}

	/** Every stored profile as flat settings with its secrets. */
	public async listProfileSettings(): Promise<ProviderSettingsWithId[]> {
		return await this.lock(async () =>
			Promise.all(
				Object.values((await this.load()).apiConfigs).map((profile) => this.toProviderSettings(profile)),
			),
		)
	}

	/** The stored profiles as they are (no secrets); unlike `export()`, nothing is filtered out. */
	public async readProfiles(): Promise<ProviderProfilesData> {
		try {
			return await this.lock(async () => structuredClone(await this.load()))
		} catch (error) {
			throw new Error(`Failed to read provider profiles: ${error}`)
		}
	}

	public async export(): Promise<ProviderProfilesEnvelope> {
		try {
			return await this.lock(async () => {
				const profiles = structuredClone(providerProfilesSchema.parse(await this.load()))
				const configs = profiles.apiConfigs
				for (const name in configs) {
					const persistedProfile = configs[name]
					if (this.isOpaqueProfile(persistedProfile)) {
						// Preserve retired and future-provider profiles as opaque payloads.
						continue
					}

					// Resolve the profile's model information (no handler is built)
					try {
						const modelInfo = resolveProviderModel(providerProfileToLegacySettings(persistedProfile)).info

						// Check if the model supports reasoning budgets
						const supportsReasoningBudget =
							modelInfo.supportsReasoningBudget || modelInfo.requiredReasoningBudget

						// modelMaxThinkingTokens only applies to reasoning budgets, but modelMaxTokens
						// also caps output on models that expose a configurable max (e.g. GLM), so keep
						// it whenever the model supports either feature.
						const supportsMaxTokens = supportsReasoningBudget || modelInfo.supportsMaxTokens

						if (!supportsReasoningBudget) {
							delete persistedProfile.shared?.modelMaxThinkingTokens
						}

						if (!supportsMaxTokens) {
							delete persistedProfile.shared?.modelMaxTokens
						}
					} catch (error) {
						// If we can't resolve the model info, skip filtering
						// to avoid accidental data loss from incomplete configurations
						logger.warn(`Skipping token field filtering for config '${name}': ${error}`)
					}
				}
				return createProviderProfilesEnvelope(profiles)
			})
		} catch (error) {
			throw new Error(`Failed to export provider profiles: ${error}`)
		}
	}

	/**
	 * Replaces every profile. Secrets are not part of the input: the ones stored
	 * for a profile id stay attached to that id.
	 */
	public async import(providerProfiles: ProviderProfilesInput) {
		try {
			return await this.lock(() => this.store(providerProfiles))
		} catch (error) {
			throw new Error(`Failed to import provider profiles: ${error}`)
		}
	}

	/**
	 * Reset provider profiles: they leave the settings file, and the copy in
	 * VS Code's secret storage goes too, or the next read would move it back.
	 */
	public async resetAllConfigs() {
		return await this.lock(async () => {
			await this.context.secrets.delete(this.secretsKey)
			await this.context.secrets.delete(this.profileSecretsKey)
			this.transaction!.reset = true
			this.transaction!.changed = true
		})
	}

	private get secretsKey() {
		return `${ProviderSettingsManager.SCOPE_PREFIX}api_config`
	}

	private async load(): Promise<ProviderProfilesData> {
		try {
			return structuredClone((await this.profilesOfTransaction()).data)
		} catch (error) {
			if (error instanceof ZodError && TelemetryService.hasInstance()) {
				TelemetryService.instance.capture(TelemetryEventName.SCHEMA_VALIDATION_ERROR, {
					schemaName: "ProviderProfiles",
					error: error.format(),
				})
			}

			throw new Error(`Failed to read provider profiles from ${SETTINGS_PATH}: ${error}`)
		}
	}

	private async store(providerProfiles: ProviderProfilesInput) {
		const apiConfigs = Object.fromEntries(
			Object.entries(providerProfiles.apiConfigs).map(([name, profile]) => [
				name,
				"provider" in profile ? profile : createKnownPersistedProviderProfile(profile),
			]),
		)
		;(await this.profilesOfTransaction()).data = createProviderProfilesEnvelope({
			...providerProfiles,
			apiConfigs,
		}).data
		this.transaction!.changed = true
	}

	private findUniqueProfileName(baseName: string, existingNames: Set<string>): string {
		if (!existingNames.has(baseName)) {
			return baseName
		}

		// Try _local first
		const localName = `${baseName}_local`
		if (!existingNames.has(localName)) {
			return localName
		}

		// Try _1, _2, etc.
		let counter = 1
		let candidateName: string
		do {
			candidateName = `${baseName}_${counter}`
			counter++
		} while (existingNames.has(candidateName))

		return candidateName
	}

	public async syncCloudProfiles(
		cloudProfiles: Record<string, ProviderSettingsWithId>,
		currentActiveProfileName?: string,
	): Promise<SyncCloudProfilesResult> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				const changedProfiles: string[] = []
				const existingNames = new Set(Object.keys(providerProfiles.apiConfigs))

				let activeProfileChanged = false
				let activeProfileId = ""

				if (currentActiveProfileName && providerProfiles.apiConfigs[currentActiveProfileName]) {
					activeProfileId = providerProfiles.apiConfigs[currentActiveProfileName].id || ""
				}

				const currentCloudIds = new Set(providerProfiles.cloudProfileIds || [])
				const newCloudIds = new Set(
					Object.values(cloudProfiles)
						.map((p) => p.id)
						.filter((id): id is string => Boolean(id)),
				)

				// Step 1: Delete profiles that are cloud-managed but not in the new cloud profiles
				for (const [name, profile] of Object.entries(providerProfiles.apiConfigs)) {
					if (profile.id && currentCloudIds.has(profile.id) && !newCloudIds.has(profile.id)) {
						// Check if we're deleting the active profile
						if (name === currentActiveProfileName) {
							activeProfileChanged = true
							activeProfileId = "" // Clear the active profile ID since it's being deleted
						}
						delete providerProfiles.apiConfigs[name]
						changedProfiles.push(name)
						existingNames.delete(name)
					}
				}

				// Step 2: Process each cloud profile
				for (const [cloudName, cloudProfile] of Object.entries(cloudProfiles)) {
					if (!cloudProfile.id) {
						continue // Skip profiles without IDs
					}

					// Find existing profile with matching ID
					const existingEntry = Object.entries(providerProfiles.apiConfigs).find(
						([_, profile]) => profile.id === cloudProfile.id,
					)

					if (existingEntry) {
						// Step 3: Update existing profile
						const [existingName, existingProfile] = existingEntry

						// Check if this is the active profile
						const isActiveProfile = existingName === currentActiveProfileName

						// Merge settings, preserving secret keys
						const existingSettings = await this.toProviderSettings(existingProfile)
						const mergedSettings = { ...existingSettings, ...cloudProfile }
						const updatedProfile = createKnownPersistedProviderProfile(mergedSettings)
						const runtimeChanged = !deepEqual(existingSettings, mergedSettings)
						// The keys were issued for the server the profile used to name.
						if (!sameKeyDestination(existingSettings, mergedSettings)) {
							await this.deleteProfileSecrets(cloudProfile.id)
						}

						// Check if the profile actually changed using deepEqual
						const profileChanged = !deepEqual(existingProfile, updatedProfile)

						// Handle name change
						if (existingName !== cloudName) {
							// Remove old entry
							delete providerProfiles.apiConfigs[existingName]
							existingNames.delete(existingName)

							// Handle name conflict
							const finalName = cloudName
							if (existingNames.has(cloudName)) {
								// There's a conflict - rename the existing non-cloud profile
								const conflictingProfile = providerProfiles.apiConfigs[cloudName]
								if (conflictingProfile.id !== cloudProfile.id) {
									const newName = this.findUniqueProfileName(cloudName, existingNames)
									providerProfiles.apiConfigs[newName] = conflictingProfile
									existingNames.add(newName)
									changedProfiles.push(newName)
								}
								delete providerProfiles.apiConfigs[cloudName]
								existingNames.delete(cloudName)
							}

							// Add updated profile with new name
							providerProfiles.apiConfigs[finalName] = updatedProfile
							existingNames.add(finalName)
							changedProfiles.push(finalName)
							if (existingName !== finalName) {
								changedProfiles.push(existingName) // Mark old name as changed (deleted)
							}

							// If this was the active profile, mark it as changed
							if (isActiveProfile && runtimeChanged) {
								activeProfileChanged = true
								activeProfileId = cloudProfile.id || ""
							}
						} else if (profileChanged) {
							// Same name, but profile content changed - update in place
							providerProfiles.apiConfigs[existingName] = updatedProfile
							changedProfiles.push(existingName)

							// If this was the active profile and settings changed, mark it as changed
							if (isActiveProfile && runtimeChanged) {
								activeProfileChanged = true
								activeProfileId = cloudProfile.id || ""
							}
						}
						// If name is the same and profile hasn't changed, do nothing
					} else {
						// Step 4: Add new cloud profile
						const finalName = cloudName

						// Handle name conflict with existing non-cloud profile
						if (existingNames.has(cloudName)) {
							const existingProfile = providerProfiles.apiConfigs[cloudName]
							if (existingProfile.id !== cloudProfile.id) {
								// Rename the existing profile
								const newName = this.findUniqueProfileName(cloudName, existingNames)
								providerProfiles.apiConfigs[newName] = existingProfile
								existingNames.add(newName)
								changedProfiles.push(newName)

								// Remove the old entry
								delete providerProfiles.apiConfigs[cloudName]
								existingNames.delete(cloudName)
							}
						}

						// Add the new cloud profile (without secret keys)
						const newProfile = createKnownPersistedProviderProfile(cloudProfile)

						providerProfiles.apiConfigs[finalName] = newProfile
						existingNames.add(finalName)
						changedProfiles.push(finalName)
					}
				}

				// Step 5: Handle case where all profiles might be deleted
				if (Object.keys(providerProfiles.apiConfigs).length === 0 && changedProfiles.length > 0) {
					// Create a default profile only if we have changed profiles
					const defaultProfile: PersistedProviderProfile = {
						id: this.generateId(),
						provider: { providerId: "anthropic", config: {} },
					}
					providerProfiles.apiConfigs["default"] = defaultProfile
					activeProfileChanged = true
					activeProfileId = defaultProfile.id || ""
					changedProfiles.push("default")
				}

				// Step 6: If active profile was deleted, find a replacement
				if (activeProfileChanged && !activeProfileId) {
					const firstProfile = Object.values(providerProfiles.apiConfigs)[0]
					if (firstProfile?.id) {
						activeProfileId = firstProfile.id
					}
				}

				// Step 7: Update cloudProfileIds
				providerProfiles.cloudProfileIds = Array.from(newCloudIds)

				// Save the updated profiles
				await this.store(providerProfiles)

				return {
					hasChanges: changedProfiles.length > 0,
					activeProfileChanged,
					activeProfileId,
				}
			})
		} catch (error) {
			throw new Error(`Failed to sync cloud profiles: ${error}`)
		}
	}
}
