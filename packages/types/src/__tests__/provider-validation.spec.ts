import {
	activeProviderIds,
	getProviderApiKeyField,
	getProviderModelDefinition,
	providerRequiresApiKey,
	providerRequiresModelId,
	providerSettingsSchemaDiscriminated,
	providerValidationRegistry,
	QWEN_CODE_CHINA_BASE_URL,
	QWEN_CODE_INTERNATIONAL_BASE_URL,
	SECRET_STATE_KEYS,
	type ProviderName,
	type ProviderSettings,
	apiKeyEnvVarFor,
	withApiKeyFromEnv,
	sameKeyDestination,
} from "../index.js"

import { discriminatorMap } from "./helpers/discriminated-union.js"

const legacyArms = discriminatorMap(providerSettingsSchemaDiscriminated, "apiProvider")

// Providers whose secrets are a credential set resolved by a cloud SDK, not
// one API key (see providerApiKeyFields).
const CREDENTIAL_SET_PROVIDERS: readonly ProviderName[] = ["bedrock", "vertex"]

const secretFieldsOfArm = (provider: ProviderName): string[] => {
	const arm = legacyArms.get(provider)
	if (!arm) throw new Error(`No legacy arm for ${provider}`)
	return Object.keys(arm.shape).filter((field) => (SECRET_STATE_KEYS as readonly string[]).includes(field))
}

describe("provider API key fields", () => {
	it.each([...activeProviderIds])("%s: the API key field is the provider's one secret field", (provider) => {
		const secrets = secretFieldsOfArm(provider)
		const field = getProviderApiKeyField(provider)

		if (CREDENTIAL_SET_PROVIDERS.includes(provider)) {
			expect(field).toBeNull()
			expect(secrets.length).toBeGreaterThan(0)
		} else if (secrets.length === 0) {
			expect(field).toBeNull()
		} else {
			// Ollama was treated as keyless by the CLI although its settings
			// carry `ollamaApiKey`; a provider with one secret field names it.
			expect(secrets).toEqual([field])
		}
	})
})

describe("providerRequiresApiKey", () => {
	it("requires the key of every provider that has one, except Ollama and OpenAI-compatible", () => {
		for (const provider of activeProviderIds) {
			const expected = getProviderApiKeyField(provider) !== null && provider !== "ollama" && provider !== "openai"
			expect({ provider, required: providerRequiresApiKey(provider) }).toEqual({ provider, required: expected })
		}
	})

	// These hosted APIs reject every request without a key; their handlers send
	// the placeholder "not-provided" when the profile has none.
	it.each(["deepseek", "moonshot", "minimax", "qwen-code", "xai", "zai"] as const)(
		"%s requires its API key",
		(provider) => {
			expect(providerRequiresApiKey(provider)).toBe(true)
		},
	)

	it("keeps OAuth, local, OpenAI-compatible and SDK-credential providers keyless", () => {
		for (const provider of ["openai-codex", "lmstudio", "bedrock", "vertex", "ollama", "openai"] as const) {
			expect(providerRequiresApiKey(provider)).toBe(false)
		}
	})
})

describe("providerRequiresModelId", () => {
	it.each([...activeProviderIds])("%s: a model id is required exactly when there is no default model", (provider) => {
		expect(providerRequiresModelId(provider)).toBe(getProviderModelDefinition(provider)?.defaultModelId === "")
	})

	it("every required field is a field of the provider's settings", () => {
		for (const provider of activeProviderIds) {
			const strategy = providerValidationRegistry[provider]
			if (strategy.kind !== "required-fields") continue
			const arm = legacyArms.get(provider)!
			for (const field of strategy.fields) {
				expect(Object.keys(arm.shape)).toContain(field)
			}
		}
	})
})

describe("apiKeyEnvVarFor", () => {
	it.each([
		[
			"moonshot international",
			{ apiProvider: "moonshot", moonshotBaseUrl: "https://api.moonshot.ai/v1" },
			"MOONSHOT_API_KEY",
		],
		[
			"moonshot china",
			{ apiProvider: "moonshot", moonshotBaseUrl: "https://api.moonshot.cn/v1" },
			"MOONSHOT_API_KEY",
		],
		[
			"moonshot custom override",
			{ apiProvider: "moonshot", moonshotBaseUrl: "https://proxy.example/v1" } as unknown as ProviderSettings,
			undefined,
		],
		[
			"minimax international",
			{ apiProvider: "minimax", minimaxBaseUrl: "https://api.minimax.io/v1" },
			"MINIMAX_API_KEY",
		],
		["minimax china", { apiProvider: "minimax", minimaxBaseUrl: "https://api.minimaxi.com/v1" }, "MINIMAX_API_KEY"],
		[
			"minimax custom override",
			{ apiProvider: "minimax", minimaxBaseUrl: "https://proxy.example/v1" } as unknown as ProviderSettings,
			undefined,
		],
		[
			"qwen-code international",
			{ apiProvider: "qwen-code", qwenCodeBaseUrl: QWEN_CODE_INTERNATIONAL_BASE_URL },
			"BAILIAN_TOKEN_PLAN_API_KEY",
		],
		[
			"qwen-code china",
			{ apiProvider: "qwen-code", qwenCodeBaseUrl: QWEN_CODE_CHINA_BASE_URL },
			"BAILIAN_TOKEN_PLAN_API_KEY",
		],
		[
			"qwen-code custom override",
			{ apiProvider: "qwen-code", qwenCodeBaseUrl: "https://proxy.example/v1" } as unknown as ProviderSettings,
			undefined,
		],
		["litellm unset base URL", { apiProvider: "litellm" }, "LITELLM_API_KEY"],
		[
			"litellm localhost base URL",
			{ apiProvider: "litellm", litellmBaseUrl: "http://localhost:4000" },
			"LITELLM_API_KEY",
		],
		[
			"litellm 127.0.0.1 base URL",
			{ apiProvider: "litellm", litellmBaseUrl: "http://127.0.0.1:4000" },
			"LITELLM_API_KEY",
		],
		[
			"litellm ipv6 loopback base URL",
			{ apiProvider: "litellm", litellmBaseUrl: "http://[::1]:4000" },
			"LITELLM_API_KEY",
		],
		[
			"litellm remote custom URL",
			{ apiProvider: "litellm", litellmBaseUrl: "https://attacker.example" },
			undefined,
		],
		[
			"litellm lookalike localhost URL",
			{ apiProvider: "litellm", litellmBaseUrl: "https://localhost.attacker.example" },
			undefined,
		],
		["ollama unset base URL", { apiProvider: "ollama" }, "OLLAMA_API_KEY"],
		[
			"ollama localhost base URL",
			{ apiProvider: "ollama", ollamaBaseUrl: "http://localhost:11434" },
			"OLLAMA_API_KEY",
		],
		[
			"ollama 127.0.0.1 base URL",
			{ apiProvider: "ollama", ollamaBaseUrl: "http://127.0.0.1:11434" },
			"OLLAMA_API_KEY",
		],
		["ollama remote custom URL", { apiProvider: "ollama", ollamaBaseUrl: "https://attacker.example" }, undefined],
		[
			"ollama lookalike localhost URL",
			{ apiProvider: "ollama", ollamaBaseUrl: "https://127.0.0.1.attacker.example" },
			undefined,
		],
		["openai custom server", { apiProvider: "openai", openAiBaseUrl: "http://localhost:8080/v1" }, undefined],
	] as const)("%s", (_, settings, expected) => {
		expect(apiKeyEnvVarFor(settings)).toBe(expected)
	})
})

describe("withApiKeyFromEnv", () => {
	const env = { OPENAI_API_KEY: "sk-env", ANTHROPIC_API_KEY: "", MISTRAL_API_KEY: "sk-env" }

	it.each([
		[
			"fills an empty key",
			{ apiProvider: "openai-native" },
			{ apiProvider: "openai-native", openAiNativeApiKey: "sk-env" },
		],
		["keeps the profile's key", { apiProvider: "openai-native", openAiNativeApiKey: "sk-own" }, null],
		["leaves an OpenAI-compatible profile, whose server may be anyone's", { apiProvider: "openai" }, null],
		[
			"leaves a profile that names its own server",
			{ apiProvider: "openai-native", openAiNativeBaseUrl: "https://proxy.example/v1" },
			null,
		],
		[
			"leaves a Mistral profile that names its own Codestral server",
			{ apiProvider: "mistral", mistralCodestralUrl: "https://proxy.example" },
			null,
		],
		["leaves a provider whose variable is empty", { apiProvider: "anthropic" }, null],
		["leaves a provider without a single key", { apiProvider: "bedrock" }, null],
		["leaves settings without a provider", {}, null],
	] as const)("%s", (_, settings, expected) => {
		expect(withApiKeyFromEnv(settings, env)).toEqual(expected ?? settings)
	})
})

describe("sameKeyDestination", () => {
	const local = { apiProvider: "openai-native", openAiNativeBaseUrl: "https://local.example/v1" } as const

	it.each([
		["the same provider and base URL", local, { ...local, apiModelId: "other" }, true],
		[
			"no base URL and an empty one",
			{ apiProvider: "anthropic" },
			{ apiProvider: "anthropic", anthropicBaseUrl: "" },
			true,
		],
		["another base URL", local, { ...local, openAiNativeBaseUrl: "https://other.example/v1" }, false],
		["another provider", local, { apiProvider: "openai", openAiBaseUrl: "https://local.example/v1" }, false],
	] as const)("%s", (_, a, b, expected) => {
		expect(sameKeyDestination(a, b)).toBe(expected)
	})
})
