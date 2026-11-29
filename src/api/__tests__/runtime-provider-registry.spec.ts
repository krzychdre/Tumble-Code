import { activeProviderIds, type ProviderSettings } from "@tumble-code/types"

type MockHandlerInstance = {
	providerClass: string
	options: unknown
}

const { providerMocks, nativeOllamaMock } = vi.hoisted(() => {
	const providerClassNames = [
		"AnthropicHandler",
		"AnthropicVertexHandler",
		"AwsBedrockHandler",
		"DeepSeekHandler",
		"FakeAIHandler",
		"GeminiHandler",
		"LiteLLMHandler",
		"LmStudioHandler",
		"MiniMaxHandler",
		"MistralHandler",
		"MoonshotHandler",
		"OpenAiCodexHandler",
		"OpenAiHandler",
		"OpenAiNativeHandler",
		"OpenRouterHandler",
		"QwenCodeHandler",
		"VertexHandler",
		"VsCodeLmHandler",
		"XAIHandler",
		"ZAiHandler",
	] as const

	const makeMockHandler = (providerClass: string) =>
		class MockHandler {
			readonly providerClass = providerClass

			constructor(readonly options: unknown) {}

			// Every ApiHandler has it; buildApiHandler wraps it in the model's request limit.
			createMessage() {}
		}

	return {
		providerMocks: Object.fromEntries(
			providerClassNames.map((providerClass) => [providerClass, makeMockHandler(providerClass)]),
		),
		nativeOllamaMock: makeMockHandler("NativeOllamaHandler"),
	}
})

vi.mock("../providers", () => providerMocks)
vi.mock("../providers/native-ollama", () => ({ NativeOllamaHandler: nativeOllamaMock }))

import { buildApiHandler } from "../index"
import { runtimeProviderRegistry, type RuntimeProviderId } from "../runtime-provider-registry"

const runtimeProviderCases = [
	["openrouter", "OpenRouterHandler"],
	["litellm", "LiteLLMHandler"],
	["deepseek", "DeepSeekHandler"],
	["ollama", "NativeOllamaHandler"],
	["lmstudio", "LmStudioHandler"],
	["vscode-lm", "VsCodeLmHandler"],
	["openai", "OpenAiHandler"],
	["fake-ai", "FakeAIHandler"],
	["anthropic", "AnthropicHandler"],
	["bedrock", "AwsBedrockHandler"],
	["gemini", "GeminiHandler"],
	["mistral", "MistralHandler"],
	["moonshot", "MoonshotHandler"],
	["minimax", "MiniMaxHandler"],
	["openai-codex", "OpenAiCodexHandler"],
	["openai-native", "OpenAiNativeHandler"],
	["qwen-code", "QwenCodeHandler"],
	["vertex", "VertexHandler"],
	["xai", "XAIHandler"],
	["zai", "ZAiHandler"],
] as const satisfies readonly (readonly [RuntimeProviderId, string])[]

const asMockHandler = (handler: ReturnType<typeof buildApiHandler>): MockHandlerInstance =>
	handler as unknown as MockHandlerInstance

describe("runtimeProviderRegistry", () => {
	it("covers every portable active/hidden provider", () => {
		expect(Object.keys(runtimeProviderRegistry).sort()).toEqual([...activeProviderIds].sort())
		expect(runtimeProviderCases.map(([providerId]) => providerId).sort()).toEqual([...activeProviderIds].sort())
	})

	it.each(runtimeProviderCases)("builds the %s handler and forwards its options", (apiProvider, providerClass) => {
		const handler = asMockHandler(
			buildApiHandler({
				apiProvider,
				apiModelId: "test-model",
				apiKey: "test-key",
			}),
		)

		expect(handler.providerClass).toBe(providerClass)
		expect(handler.options).toEqual({ apiModelId: "test-model", apiKey: "test-key" })
	})

	it("preserves the Anthropic Vertex selection and option forwarding for Claude models", () => {
		const handler = asMockHandler(
			buildApiHandler({
				apiProvider: "vertex",
				apiModelId: "claude-3-7-sonnet",
				vertexProjectId: "project-id",
				vertexRegion: "region",
			}),
		)

		expect(handler.providerClass).toBe("AnthropicVertexHandler")
		expect(handler.options).toEqual({
			apiModelId: "claude-3-7-sonnet",
			vertexProjectId: "project-id",
			vertexRegion: "region",
		})
	})

	// Regression (defect 1): an unset or empty id runs the default model, a Claude model, so it must be
	// built on the Anthropic Vertex handler. It used to get the Gemini handler with the Claude id.
	it.each([
		["no model id", {}],
		["an empty model id", { apiModelId: "" }],
	])("builds the Anthropic Vertex handler for %s (the default is a Claude model)", (_, modelSettings) => {
		const handler = asMockHandler(buildApiHandler({ apiProvider: "vertex", ...modelSettings }))

		expect(handler.providerClass).toBe("AnthropicVertexHandler")
	})

	it.each(["gemini-9-ultra", "llama-9-maas"])("keeps the unknown non-Claude id %s on the Vertex handler", (id) => {
		expect(asMockHandler(buildApiHandler({ apiProvider: "vertex", apiModelId: id })).providerClass).toBe(
			"VertexHandler",
		)
	})

	it("defaults an undefined provider to Anthropic", () => {
		const handler = asMockHandler(buildApiHandler({ apiModelId: "claude-default" }))

		expect(handler.providerClass).toBe("AnthropicHandler")
		expect(handler.options).toEqual({ apiModelId: "claude-default" })
	})

	// gemini-cli never had a runtime handler: profiles naming it silently ran on
	// the Anthropic handler (with an Anthropic key, if any). It is retired now.
	it("rejects gemini-cli as retired instead of running it on the Anthropic handler", () => {
		expect(() => buildApiHandler({ apiProvider: "gemini-cli", apiModelId: "gemini-model" })).toThrow(
			'Sorry, provider "gemini-cli" is no longer supported.',
		)
	})

	it("rejects an unknown provider ID instead of executing with a fallback", () => {
		const configuration = {
			apiProvider: "future-provider",
			apiModelId: "future-model",
		} as unknown as ProviderSettings

		expect(() => buildApiHandler(configuration)).toThrow(
			'Provider "future-provider" is unknown to this version and cannot be executed.',
		)
	})

	it("continues to reject retired provider IDs before registry lookup", () => {
		expect(() => buildApiHandler({ apiProvider: "groq" })).toThrow('Sorry, provider "groq" is no longer supported.')
	})

	it.each([
		["the CLI fills it from the provider's variable", "1", { openRouterApiKey: "env-key" }],
		["the editor leaves it empty", "", {}],
	])("a profile without a key: %s", (_name, runtime, key) => {
		vi.stubEnv("ROO_CLI_RUNTIME", runtime)
		vi.stubEnv("OPENROUTER_API_KEY", "env-key")
		try {
			const handler = asMockHandler(buildApiHandler({ apiProvider: "openrouter", openRouterModelId: "m" }))

			expect(handler.options).toEqual({ openRouterModelId: "m", ...key })
		} finally {
			vi.unstubAllEnvs()
		}
	})
})
