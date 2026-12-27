import type { ProviderProfilesData } from "@tumble-code/types"

import { reconcileCloudProfiles } from "../reconcileCloudProfiles"

const baseProfiles = (overrides: Partial<ProviderProfilesData> = {}): ProviderProfilesData => ({
	currentApiConfigName: "local",
	apiConfigs: {
		local: { id: "local-1", provider: { providerId: "anthropic", config: {} } },
	},
	modeApiConfigs: {},
	cloudProfileIds: [],
	...overrides,
})

describe("reconcileCloudProfiles", () => {
	it("does not mutate the input profiles object", () => {
		const input = baseProfiles()
		const snapshot = structuredClone(input)

		const output = reconcileCloudProfiles({
			profiles: input,
			secrets: {},
			cloudProfiles: {
				work: { id: "cloud-1", apiProvider: "openai" },
			},
			generateId: () => "generated-id",
		})

		expect(input).toEqual(snapshot)
		expect(output.profiles.apiConfigs.work?.id).toBe("cloud-1")
		expect(output.result).toEqual({
			hasChanges: true,
			activeProfileChanged: false,
			activeProfileId: "",
		})
	})

	it("renames an existing cloud profile and updates currentApiConfigName", () => {
		const output = reconcileCloudProfiles({
			profiles: baseProfiles({
				currentApiConfigName: "old-name",
				apiConfigs: {
					"old-name": { id: "cloud-1", provider: { providerId: "openai", config: {} } },
				},
				cloudProfileIds: ["cloud-1"],
			}),
			secrets: { "cloud-1": { openAiApiKey: "sk-1" } },
			cloudProfiles: {
				"new-name": { id: "cloud-1", apiProvider: "openai" },
			},
			currentActiveProfileName: "old-name",
			generateId: () => "generated-id",
		})

		expect(output.profiles.apiConfigs["old-name"]).toBeUndefined()
		expect(output.profiles.apiConfigs["new-name"]?.id).toBe("cloud-1")
		expect(output.profiles.currentApiConfigName).toBe("new-name")
		expect(output.result).toEqual({
			hasChanges: true,
			activeProfileChanged: false,
			activeProfileId: "cloud-1",
		})
		expect(output.invalidatedSecretProfileIds).toEqual([])
	})

	it("resolves conflicts with a different id using _local, then _1, _2 suffixes", () => {
		const output = reconcileCloudProfiles({
			profiles: baseProfiles({
				currentApiConfigName: "team",
				apiConfigs: {
					team: { id: "local-a", provider: { providerId: "anthropic", config: {} } },
					team_local: { id: "local-b", provider: { providerId: "anthropic", config: {} } },
					team_1: { id: "local-c", provider: { providerId: "anthropic", config: {} } },
				},
			}),
			secrets: {},
			cloudProfiles: {
				team: { id: "cloud-1", apiProvider: "openai" },
			},
			generateId: () => "generated-id",
		})

		expect(output.profiles.apiConfigs.team?.id).toBe("cloud-1")
		expect(output.profiles.apiConfigs.team_2?.id).toBe("local-a")
		expect(output.profiles.currentApiConfigName).toBe("team_2")
		expect(output.result.hasChanges).toBe(true)
	})

	it("resolves rename conflicts with a different id and updates currentApiConfigName", () => {
		const output = reconcileCloudProfiles({
			profiles: baseProfiles({
				currentApiConfigName: "target",
				apiConfigs: {
					target: { id: "local-1", provider: { providerId: "anthropic", config: {} } },
					source: { id: "cloud-1", provider: { providerId: "openai", config: {} } },
				},
				cloudProfileIds: ["cloud-1"],
			}),
			secrets: {},
			cloudProfiles: {
				target: { id: "cloud-1", apiProvider: "openai" },
			},
			generateId: () => "generated-id",
		})

		expect(output.profiles.apiConfigs.source).toBeUndefined()
		expect(output.profiles.apiConfigs.target?.id).toBe("cloud-1")
		expect(output.profiles.apiConfigs.target_local?.id).toBe("local-1")
		expect(output.profiles.currentApiConfigName).toBe("target_local")
	})

	it("replaces an existing profile in place without renaming when ids match", () => {
		const output = reconcileCloudProfiles({
			profiles: baseProfiles({
				currentApiConfigName: "work",
				apiConfigs: {
					work: {
						id: "cloud-1",
						provider: { providerId: "openai", config: { openAiModelId: "gpt-4o" } },
					},
				},
				cloudProfileIds: ["cloud-1"],
			}),
			secrets: { "cloud-1": { openAiApiKey: "sk-keep" } },
			cloudProfiles: {
				work: { id: "cloud-1", apiProvider: "openai", openAiModelId: "gpt-4.1" },
			},
			currentActiveProfileName: "work",
			generateId: () => "generated-id",
		})

		expect(Object.keys(output.profiles.apiConfigs)).toEqual(["work"])
		expect(output.profiles.apiConfigs.work).toMatchObject({
			id: "cloud-1",
			provider: { providerId: "openai", config: { openAiModelId: "gpt-4.1" } },
		})
		expect(output.result).toEqual({
			hasChanges: true,
			activeProfileChanged: true,
			activeProfileId: "cloud-1",
		})
		expect(output.invalidatedSecretProfileIds).toEqual([])
	})

	it("invalidates secrets when a cloud profile is removed and falls back to the first remaining profile", () => {
		const output = reconcileCloudProfiles({
			profiles: baseProfiles({
				currentApiConfigName: "cloud-active",
				apiConfigs: {
					"cloud-active": { id: "cloud-1", provider: { providerId: "openai", config: {} } },
					fallback: { id: "local-1", provider: { providerId: "anthropic", config: {} } },
				},
				cloudProfileIds: ["cloud-1"],
			}),
			secrets: { "cloud-1": { openAiApiKey: "sk-1" } },
			cloudProfiles: {},
			currentActiveProfileName: "cloud-active",
			generateId: () => "generated-id",
		})

		expect(output.profiles.apiConfigs["cloud-active"]).toBeUndefined()
		expect(output.profiles.cloudProfileIds).toEqual([])
		expect(output.invalidatedSecretProfileIds).toEqual(["cloud-1"])
		expect(output.result).toEqual({
			hasChanges: true,
			activeProfileChanged: true,
			activeProfileId: "local-1",
		})
	})

	it("creates a default profile when deleting the last remaining cloud profile", () => {
		const output = reconcileCloudProfiles({
			profiles: baseProfiles({
				currentApiConfigName: "only-cloud",
				apiConfigs: {
					"only-cloud": { id: "cloud-1", provider: { providerId: "openai", config: {} } },
				},
				cloudProfileIds: ["cloud-1"],
			}),
			secrets: { "cloud-1": { openAiApiKey: "sk-1" } },
			cloudProfiles: {},
			currentActiveProfileName: "only-cloud",
			generateId: () => "new-default-id",
		})

		expect(output.profiles.apiConfigs).toEqual({
			default: { id: "new-default-id", provider: { providerId: "anthropic", config: {} } },
		})
		expect(output.invalidatedSecretProfileIds).toEqual(["cloud-1"])
		expect(output.result).toEqual({
			hasChanges: true,
			activeProfileChanged: true,
			activeProfileId: "new-default-id",
		})
	})

	it("invalidates secrets when a cloud profile changes its key destination", () => {
		const output = reconcileCloudProfiles({
			profiles: baseProfiles({
				currentApiConfigName: "custom",
				apiConfigs: {
					custom: {
						id: "cloud-1",
						provider: {
							providerId: "openai",
							config: { openAiBaseUrl: "https://server-a.example/v1" },
						},
					},
				},
				cloudProfileIds: ["cloud-1"],
			}),
			secrets: { "cloud-1": { openAiApiKey: "sk-server-a" } },
			cloudProfiles: {
				custom: {
					id: "cloud-1",
					apiProvider: "openai",
					openAiBaseUrl: "https://server-b.example/v1",
				},
			},
			currentActiveProfileName: "custom",
			generateId: () => "generated-id",
		})

		expect(output.invalidatedSecretProfileIds).toEqual(["cloud-1"])
		expect(output.result).toEqual({
			hasChanges: true,
			activeProfileChanged: true,
			activeProfileId: "cloud-1",
		})
	})

	it("reports no changes when cloud profile matches existing state", () => {
		const output = reconcileCloudProfiles({
			profiles: baseProfiles({
				currentApiConfigName: "work",
				apiConfigs: {
					work: {
						id: "cloud-1",
						provider: { providerId: "openai", config: { openAiModelId: "gpt-4o" } },
					},
				},
				cloudProfileIds: ["cloud-1"],
			}),
			secrets: { "cloud-1": { openAiApiKey: "sk-keep" } },
			cloudProfiles: {
				work: { id: "cloud-1", apiProvider: "openai", openAiModelId: "gpt-4o" },
			},
			currentActiveProfileName: "work",
			generateId: () => "generated-id",
		})

		expect(output.result).toEqual({
			hasChanges: false,
			activeProfileChanged: false,
			activeProfileId: "cloud-1",
		})
		expect(output.invalidatedSecretProfileIds).toEqual([])
	})
})
