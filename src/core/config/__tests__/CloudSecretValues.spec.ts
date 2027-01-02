// npx vitest run core/config/__tests__/CloudSecretValues.spec.ts

import fs from "fs"

import type { ExtensionContext } from "vscode"

import { CloudSecretValues } from "../CloudSecretValues"
import type { ContextProxy } from "../ContextProxy"
import { ProviderSettingsManager } from "../ProviderSettingsManager"
import { SETTINGS_PATH } from "../profilesFile"

const newManager = () =>
	new ProviderSettingsManager({
		secrets: { get: async () => undefined },
		// The profiles moved out of secret storage already.
		globalState: { get: () => true },
	} as unknown as ExtensionContext)

describe("CloudSecretValues", () => {
	it("holds the keys and header values of the live settings and of every stored profile", async () => {
		const manager = newManager()
		await manager.saveConfig("active", { apiProvider: "anthropic", apiKey: "sk-TEST-LEAK-123" })
		await manager.saveConfig("other", {
			apiProvider: "openai",
			openAiApiKey: "free-form-key-7f3a9c",
			openAiHeaders: { "X-Custom-Auth": "header-secret-42" },
		})
		const contextProxy = {
			getValues: () => ({
				apiProvider: "anthropic",
				apiKey: "sk-TEST-LEAK-123",
				apiModelId: "claude-model-id",
				codeIndexQdrantApiKey: "qdrant-key-5521",
			}),
		} as unknown as ContextProxy
		const secrets = new CloudSecretValues(contextProxy, manager)

		await secrets.refresh()

		expect([...secrets.get()].sort()).toEqual(
			[
				"sk-TEST-LEAK-123",
				"qdrant-key-5521",
				"sk-TEST-LEAK-123",
				"free-form-key-7f3a9c",
				"header-secret-42",
			].sort(),
		)
	})

	it("keeps the values it has when the stored profiles cannot be read", async () => {
		const listProfileSettings = vi.fn().mockResolvedValueOnce([{ openAiApiKey: "free-form-key-7f3a9c" }])
		const secrets = new CloudSecretValues(
			{ getValues: () => ({}) } as unknown as ContextProxy,
			{ listProfileSettings } as unknown as ProviderSettingsManager,
		)
		await secrets.refresh()

		listProfileSettings.mockRejectedValueOnce(new Error("Failed to read provider profiles"))
		await secrets.refresh()

		expect(secrets.get()).toEqual(["free-form-key-7f3a9c"])
	})

	it("learns a key saved by a manager, or written into the settings file by hand once any manager reads it", async () => {
		const manager = newManager()
		const listProfileSettings = vi.spyOn(manager, "listProfileSettings")
		const secrets = new CloudSecretValues({ getValues: () => ({}) } as unknown as ContextProxy, manager)
		const list = { a: { apiProvider: "openai", openAiApiKey: "hand-key-9d2e", id: "a" } }
		fs.writeFileSync(SETTINGS_PATH, JSON.stringify({ profiles: { current: "a", list } }))

		await newManager().listConfig()

		await vi.waitFor(() => expect(secrets.get()).toEqual(["hand-key-9d2e"]))
		// Its own read finds the section it saw: no second refresh.
		await manager.listConfig()
		expect(listProfileSettings).toHaveBeenCalledTimes(1)

		await newManager().saveConfig("b", { apiProvider: "anthropic", apiKey: "saved-key-11c4" })

		await vi.waitFor(() => expect(secrets.get()).toEqual(["hand-key-9d2e", "saved-key-11c4"]))
		secrets.dispose()
	})

	it("includes crawl4aiApiToken and OpenAI Codex OAuth access/refresh/id tokens", async () => {
		const manager = newManager()
		const contextProxy = {
			getValues: () => ({ crawl4aiApiToken: "crawl-secret-token" }),
			getRawSecret: async (key: string) =>
				key === "openai-codex-oauth-credentials"
					? JSON.stringify({
							hostId: "urn:uuid:1",
							tokens: {
								access_token: "codex-access-secret",
								refresh_token: "codex-refresh-secret",
								id_token: "codex-id-secret",
								expires: 9999999999999,
							},
						})
					: undefined,
		} as unknown as ContextProxy
		const secrets = new CloudSecretValues(contextProxy, manager)

		await secrets.refresh()

		expect([...secrets.get()].sort()).toEqual(
			["codex-access-secret", "codex-id-secret", "codex-refresh-secret", "crawl-secret-token"].sort(),
		)
		secrets.dispose()
	})

	it("includes MCP server env/headers and session / env cloud tokens", async () => {
		vi.stubEnv("TUMBLE_CODE_CLOUD_TOKEN", "env-cloud-token-xyz")
		try {
			const manager = newManager()
			const contextProxy = { getValues: () => ({}) } as unknown as ContextProxy
			const secrets = new CloudSecretValues(
				contextProxy,
				manager,
				() => [
					{
						env: {
							GITHUB_TOKEN: "mcp-env-secret-1",
							NODE_ENV: "production",
							PATH: "/usr/local/bin",
							LOG_LEVEL: "development",
						},
						headers: {
							"X-Api-Key": "mcp-header-secret-2",
							"Content-Type": "application/json",
							Accept: "text/event-stream",
							Authorization: "Bearer mcp-bearer-token-5",
						},
					},
				],
				() => "active-session-token-3",
			)

			await secrets.refresh()

			expect([...secrets.get()].sort()).toEqual(
				[
					"active-session-token-3",
					"env-cloud-token-xyz",
					"mcp-env-secret-1",
					"mcp-header-secret-2",
					"Bearer mcp-bearer-token-5",
					"mcp-bearer-token-5",
				].sort(),
			)

			// Token rotations are picked up dynamically inside get() without another refresh().
			vi.stubEnv("TUMBLE_CODE_CLOUD_TOKEN", "rotated-env-token-4")
			expect(secrets.get()).toContain("rotated-env-token-4")
			secrets.dispose()
		} finally {
			vi.unstubAllEnvs()
		}
	})
})
