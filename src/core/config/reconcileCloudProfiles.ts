import deepEqual from "fast-deep-equal"

import {
	createKnownPersistedProviderProfile,
	sameKeyDestination,
	type PersistedProviderProfile,
	type ProviderProfilesData,
	type ProviderSettingsWithId,
} from "@tumble-code/types"
import { toFlatProfile, type ProfileSecrets } from "@tumble-code/core"

export interface SyncCloudProfilesResult {
	hasChanges: boolean
	activeProfileChanged: boolean
	activeProfileId: string
}

export interface ReconcileCloudProfilesInput {
	profiles: ProviderProfilesData
	secrets: ProfileSecrets
	cloudProfiles: Record<string, ProviderSettingsWithId>
	currentActiveProfileName?: string
	generateId: () => string
}

export interface ReconcileCloudProfilesOutput {
	profiles: ProviderProfilesData
	result: SyncCloudProfilesResult
	invalidatedSecretProfileIds: string[]
}

function findUniqueProfileName(baseName: string, existingNames: Set<string>): string {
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

function resolveProfileNameConflict(
	providerProfiles: ProviderProfilesData,
	existingNames: Set<string>,
	changedProfiles: string[],
	cloudName: string,
	cloudProfileId: string,
): void {
	if (!existingNames.has(cloudName)) {
		return
	}

	const conflictingProfile = providerProfiles.apiConfigs[cloudName]
	if (conflictingProfile.id !== cloudProfileId) {
		const newName = findUniqueProfileName(cloudName, existingNames)
		providerProfiles.apiConfigs[newName] = conflictingProfile
		if (providerProfiles.currentApiConfigName === cloudName) {
			providerProfiles.currentApiConfigName = newName
		}
		existingNames.add(newName)
		changedProfiles.push(newName)
	}

	delete providerProfiles.apiConfigs[cloudName]
	existingNames.delete(cloudName)
}

/**
 * Pure reconciliation of local provider profiles against the cloud organization's
 * profile set. Returns cloned updated profiles, the sync summary, and the IDs of
 * profiles whose stored secrets must be deleted (removed cloud profiles or
 * profiles whose key destination changed).
 */
export function reconcileCloudProfiles(input: ReconcileCloudProfilesInput): ReconcileCloudProfilesOutput {
	const providerProfiles = structuredClone(input.profiles)
	const { secrets, cloudProfiles, currentActiveProfileName, generateId } = input
	const changedProfiles: string[] = []
	const invalidatedSecretIds = new Set<string>()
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
			if (name === currentActiveProfileName) {
				activeProfileChanged = true
				activeProfileId = ""
			}
			delete providerProfiles.apiConfigs[name]
			invalidatedSecretIds.add(profile.id)
			changedProfiles.push(name)
			existingNames.delete(name)
		}
	}

	// Step 2: Process each cloud profile
	for (const [cloudName, cloudProfile] of Object.entries(cloudProfiles)) {
		if (!cloudProfile.id) {
			continue
		}

		const existingEntry = Object.entries(providerProfiles.apiConfigs).find(
			([_, profile]) => profile.id === cloudProfile.id,
		)

		if (existingEntry) {
			// Step 3: Update existing profile
			const [existingName, existingProfile] = existingEntry
			const isActiveProfile = existingName === currentActiveProfileName

			const profileSecrets =
				existingProfile.id && !invalidatedSecretIds.has(existingProfile.id)
					? secrets[existingProfile.id]
					: undefined
			const existingSettings = toFlatProfile(existingProfile, profileSecrets)
			const mergedSettings = { ...existingSettings, ...cloudProfile }
			const updatedProfile = createKnownPersistedProviderProfile(mergedSettings)
			const runtimeChanged = !deepEqual(existingSettings, mergedSettings)

			// The keys were issued for the server the profile used to name.
			if (!sameKeyDestination(existingSettings, mergedSettings)) {
				invalidatedSecretIds.add(cloudProfile.id)
			}

			const profileChanged = !deepEqual(existingProfile, updatedProfile)

			if (existingName !== cloudName) {
				delete providerProfiles.apiConfigs[existingName]
				existingNames.delete(existingName)

				resolveProfileNameConflict(providerProfiles, existingNames, changedProfiles, cloudName, cloudProfile.id)

				providerProfiles.apiConfigs[cloudName] = updatedProfile
				if (providerProfiles.currentApiConfigName === existingName) {
					providerProfiles.currentApiConfigName = cloudName
				}
				existingNames.add(cloudName)
				changedProfiles.push(cloudName, existingName)

				if (isActiveProfile && runtimeChanged) {
					activeProfileChanged = true
					activeProfileId = cloudProfile.id
				}
			} else if (profileChanged) {
				providerProfiles.apiConfigs[existingName] = updatedProfile
				changedProfiles.push(existingName)

				if (isActiveProfile && runtimeChanged) {
					activeProfileChanged = true
					activeProfileId = cloudProfile.id
				}
			}
		} else {
			// Step 4: Add new cloud profile (without secret keys)
			resolveProfileNameConflict(providerProfiles, existingNames, changedProfiles, cloudName, cloudProfile.id)

			const newProfile = createKnownPersistedProviderProfile(cloudProfile)
			providerProfiles.apiConfigs[cloudName] = newProfile
			existingNames.add(cloudName)
			changedProfiles.push(cloudName)
		}
	}

	// Step 5: Handle case where all profiles might be deleted
	if (Object.keys(providerProfiles.apiConfigs).length === 0 && changedProfiles.length > 0) {
		const defaultProfile: PersistedProviderProfile = {
			id: generateId(),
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

	return {
		profiles: providerProfiles,
		result: {
			hasChanges: changedProfiles.length > 0,
			activeProfileChanged,
			activeProfileId,
		},
		invalidatedSecretProfileIds: Array.from(invalidatedSecretIds),
	}
}
