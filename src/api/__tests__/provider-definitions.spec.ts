// API-6: every runtime provider entry carries its model facts (model-id field,
// model list, default model, unknown-model policy), its capabilities, and a
// `resolveModel` that reports the handler's model without building a handler.

import {
	type OrganizationAllowList,
	type ProviderSettings,
	getModelIdKeyForProvider,
	providerModelDefinitions,
	unknownModelPolicies,
	xaiDefaultModelId,
	bedrockDefaultModelId,
	deepSeekModels,
	vertexDefaultModelId,
	vertexUnknownClaudeModelInfo,
	vertexUnknownGeminiModelStandInId,
} from "@tumble-code/types"

import { ProfileValidator } from "../../shared/ProfileValidator"
import { resolveProviderModel } from "../index"
import {
	getRuntimeProviderCapabilities,
	runtimeProviderRegistry,
	type RuntimeProviderId,
} from "../runtime-provider-registry"

const { lmStudioFetchers } = vi.hoisted(() => ({
	lmStudioFetchers: {
		hasLoadedFullDetails: vi.fn(() => false),
		forceFullModelDetailsLoad: vi.fn(async () => {}),
	},
}))

// No fetched model lists: resolveModel and a freshly built handler then see
// the same (empty) lists.
vi.mock("../providers/fetchers/modelCache", async (importOriginal) => ({
	...(await importOriginal<typeof import("../providers/fetchers/modelCache")>()),
	getModelsFromCache: () => undefined,
}))

vi.mock("../providers/fetchers/lmstudio", async (importOriginal) => ({
	...(await importOriginal<typeof import("../providers/fetchers/lmstudio")>()),
	...lmStudioFetchers,
}))

vi.mock("vscode", async (importOriginal) => {
	const original = await importOriginal<typeof import("vscode")>()

	return {
		...original,
		workspace: { ...original.workspace, onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })) },
		lm: { selectChatModels: vi.fn(async () => []) },
	}
})

const UNKNOWN_MODEL_ID = "api6-unknown-model"

const runtimeProviders = Object.keys(runtimeProviderRegistry) as RuntimeProviderId[]

// Credentials some constructors insist on; unrelated to model resolution.
// What the handler constructors require: Mistral's key, the Claude-on-Vertex client's region.
const constructorOptions: Partial<ProviderSettings> = { mistralApiKey: "test-key", vertexRegion: "us-east5" }

const settingsWithModelId = (provider: RuntimeProviderId, modelId: string): ProviderSettings => {
	const field = runtimeProviderRegistry[provider].modelIdField

	if (field === "vsCodeLmModelSelector") {
		return { vsCodeLmModelSelector: { id: modelId } }
	}

	return field ? { [field]: modelId } : {}
}

// The `{ id, info }` a call reports, or the error it throws (Bedrock without a
// model id throws in both paths).
const outcome = (resolve: () => { id: string; info: unknown }) => {
	try {
		const { id, info } = resolve()
		return { id, info }
	} catch (error) {
		return { error: String(error) }
	}
}

describe("runtime provider definitions", () => {
	it.each(runtimeProviders)("%s declares its model facts, capabilities and resolver", (provider) => {
		const entry = runtimeProviderRegistry[provider]

		expect(entry).toHaveProperty("modelIdField")
		expect(unknownModelPolicies).toContain(entry.unknownModelPolicy)
		expect(typeof entry.factory).toBe("function")
		expect(typeof entry.resolveModel).toBe("function")
		expect(entry.capabilities).toEqual({
			allowedFunctionNames: expect.any(Boolean),
			needsModelPreload: expect.any(Boolean),
		})
		expect(entry.preloadModel !== undefined).toBe(entry.capabilities.needsModelPreload)

		// The runtime entry extends the portable definition, it does not copy it.
		const { modelIdField, unknownModelPolicy } = providerModelDefinitions[provider]
		expect({ modelIdField: entry.modelIdField, unknownModelPolicy: entry.unknownModelPolicy }).toEqual({
			modelIdField,
			unknownModelPolicy,
		})
	})

	it("gives a model-id field to every provider except fake-ai", () => {
		expect(runtimeProviders.filter((provider) => runtimeProviderRegistry[provider].modelIdField === null)).toEqual([
			"fake-ai",
		])
	})

	it.each(runtimeProviders.filter((provider) => runtimeProviderRegistry[provider].modelIdField !== null))(
		"lets the organization allow list resolve the %s model from its model-id field",
		(provider) => {
			const profile = { apiProvider: provider, ...settingsWithModelId(provider, UNKNOWN_MODEL_ID) }
			const allowList = (models: string[]): OrganizationAllowList => ({
				allowAll: false,
				providers: { [provider]: { allowAll: false, models } },
			})

			expect(ProfileValidator.isProfileAllowed(profile, allowList([UNKNOWN_MODEL_ID]))).toBe(true)
			expect(ProfileValidator.isProfileAllowed(profile, allowList(["another-model"]))).toBe(false)

			const field = runtimeProviderRegistry[provider].modelIdField
			expect(getModelIdKeyForProvider(provider)).toBe(field === "vsCodeLmModelSelector" ? undefined : field)
		},
	)

	describe("capabilities", () => {
		it("only Gemini restricts callable tools through allowedFunctionNames", () => {
			expect(
				runtimeProviders.filter(
					(provider) => runtimeProviderRegistry[provider].capabilities.allowedFunctionNames,
				),
			).toEqual(["gemini"])
		})

		it("only LM Studio preloads its model, through the LM Studio fetcher", async () => {
			expect(
				runtimeProviders.filter((provider) => runtimeProviderRegistry[provider].capabilities.needsModelPreload),
			).toEqual(["lmstudio"])

			await runtimeProviderRegistry.lmstudio.preloadModel!({
				lmStudioModelId: "qwen",
				lmStudioBaseUrl: "http://h:1",
			})

			expect(lmStudioFetchers.forceFullModelDetailsLoad).toHaveBeenCalledWith("http://h:1", "qwen")
		})

		it("reports no capabilities for retired providers", () => {
			expect(getRuntimeProviderCapabilities("gemini-cli")).toEqual({
				allowedFunctionNames: false,
				needsModelPreload: false,
			})
			expect(getRuntimeProviderCapabilities(undefined).allowedFunctionNames).toBe(false)
		})
	})
})

describe("resolveModel matches the handler's getModel()", () => {
	const buildableProviders = runtimeProviders.filter((provider) => provider !== "fake-ai")

	it.each(buildableProviders)("%s without a model id", (provider) => {
		const entry = runtimeProviderRegistry[provider]

		expect(outcome(() => entry.resolveModel(constructorOptions))).toEqual(
			outcome(() => entry.factory(constructorOptions).getModel()),
		)
	})

	it.each(buildableProviders)("%s with an unknown model id", (provider) => {
		const entry = runtimeProviderRegistry[provider]
		const settings = { ...constructorOptions, ...settingsWithModelId(provider, UNKNOWN_MODEL_ID) }

		expect(outcome(() => entry.resolveModel(settings))).toEqual(outcome(() => entry.factory(settings).getModel()))
	})

	it("vertex routes Claude ids to the Anthropic Vertex resolution", () => {
		const settings = { ...constructorOptions, apiModelId: "claude-haiku-4-5@20251001" }
		const entry = runtimeProviderRegistry.vertex

		expect(outcome(() => entry.resolveModel(settings))).toEqual(outcome(() => entry.factory(settings).getModel()))
	})

	// Regression (defects 1 and 3): the handler and the info used to come from two sources, so an unset id
	// built the Gemini handler while the info and id named the Claude default.
	it.each([
		["no model id", constructorOptions],
		["an empty model id", { ...constructorOptions, apiModelId: "" }],
	])("vertex with %s runs the default Claude model on the Anthropic Vertex handler", (_, settings) => {
		const entry = runtimeProviderRegistry.vertex
		const handler = entry.factory(settings)

		expect(handler.constructor.name).toBe("AnthropicVertexHandler")
		expect(handler.getModel().id).toBe(vertexDefaultModelId)
		expect(outcome(() => entry.resolveModel(settings))).toEqual(outcome(() => handler.getModel()))
	})

	// Regression (defect 2): unknown Gemini ids used to be sized with a Claude record.
	it("vertex sizes an unknown Gemini id with the Gemini stand-in without pricing", () => {
		const entry = runtimeProviderRegistry.vertex
		const apiModelId = "gemini-9-ultra"
		const handler = entry.factory({ apiModelId })
		const standIn = entry.factory({ apiModelId: vertexUnknownGeminiModelStandInId }).getModel()

		expect(handler.constructor.name).toBe("VertexHandler")
		expect(handler.getModel()).toEqual({
			...standIn,
			id: apiModelId,
			info: {
				...standIn.info,
				inputPrice: undefined,
				outputPrice: undefined,
				cacheWritesPrice: undefined,
				cacheReadsPrice: undefined,
				tiers: undefined,
				longContextPricing: undefined,
			},
		})
		expect(outcome(() => entry.resolveModel({ apiModelId }))).toEqual(outcome(() => handler.getModel()))
	})

	it("vertex sizes an unknown Claude id with the Claude stand-in", () => {
		const entry = runtimeProviderRegistry.vertex
		const settings = { ...constructorOptions, apiModelId: "claude-next-preview" }
		const handler = entry.factory(settings)

		expect(handler.constructor.name).toBe("AnthropicVertexHandler")
		expect(handler.getModel()).toMatchObject({ id: settings.apiModelId, info: vertexUnknownClaudeModelInfo })
		expect(outcome(() => entry.resolveModel(settings))).toEqual(outcome(() => handler.getModel()))
	})

	it("resolveProviderModel falls back like buildApiHandler", () => {
		expect(resolveProviderModel({}).id).toBe(runtimeProviderRegistry.anthropic.resolveModel({}).id)
		expect(() => resolveProviderModel({ apiProvider: "groq" })).toThrow(
			'Sorry, provider "groq" is no longer supported.',
		)
		expect(() => resolveProviderModel({ apiProvider: "gemini-cli", apiModelId: "claude-custom-x" })).toThrow(
			'Sorry, provider "gemini-cli" is no longer supported.',
		)
	})
})

// Owner decision 5 (2026-09-25): an unknown model id is kept (sent as is)
// with default capabilities, never silently replaced by the default model.
// Changed from the three policies pinned before: litellm, bedrock, minimax,
// openai-codex, openai-native, vertex (Gemini and Claude), xai and zai used to
// substitute their default; gemini did for ids not starting with "gemini-".
describe("unknown model id (owner decision 5)", () => {
	const kept = { policy: "keep-id" } as const

	const cases: Record<Exclude<RuntimeProviderId, "fake-ai">, { policy: string }> = {
		openrouter: kept,
		deepseek: kept,
		ollama: kept,
		lmstudio: kept,
		"vscode-lm": kept,
		openai: kept,
		mistral: kept,
		moonshot: kept,
		"qwen-code": kept,
		litellm: kept,
		minimax: kept,
		"openai-codex": kept,
		"openai-native": kept,
		vertex: kept,
		xai: kept,
		zai: kept,
		// These derive the info from the id (model family heuristics; Gemini
		// drops the prices it cannot verify).
		anthropic: { policy: "honor-custom" },
		gemini: { policy: "honor-custom" },
		bedrock: { policy: "honor-custom" },
	}

	it("covers every provider with a model-id field", () => {
		expect(Object.keys(cases).sort()).toEqual(runtimeProviders.filter((p) => p !== "fake-ai").sort())
	})

	it.each(Object.entries(cases))("%s keeps the unknown id", (provider, expected) => {
		const entry = runtimeProviderRegistry[provider as RuntimeProviderId]
		const settings = {
			...constructorOptions,
			...settingsWithModelId(provider as RuntimeProviderId, UNKNOWN_MODEL_ID),
		}

		expect(entry.unknownModelPolicy).toBe(expected.policy)
		expect(entry.resolveModel(settings).id).toBe(UNKNOWN_MODEL_ID)
	})

	it.each(["xai", "minimax", "openai-native", "zai", "deepseek"] as const)(
		"%s gives an unknown id the default model's info",
		(provider) => {
			const { info } = runtimeProviderRegistry[provider].resolveModel({ apiModelId: UNKNOWN_MODEL_ID })

			expect(info).toEqual(runtimeProviderRegistry[provider].resolveModel({}).info)
		},
	)

	it("gemini gives an unknown id the default model's capabilities without its prices", () => {
		const { info } = runtimeProviderRegistry.gemini.resolveModel({ apiModelId: UNKNOWN_MODEL_ID })

		expect(info.contextWindow).toBe(runtimeProviderRegistry.gemini.resolveModel({}).info.contextWindow)
		expect(info.inputPrice).toBeUndefined()
	})

	it("vertex keeps an unknown Claude id on the Anthropic Vertex handler", () => {
		expect(runtimeProviderRegistry.vertex.resolveModel({ apiModelId: "claude-api6-unknown" }).id).toBe(
			"claude-api6-unknown",
		)
	})

	it("an empty model id still selects the default model", () => {
		expect(runtimeProviderRegistry.xai.resolveModel({ apiModelId: "" }).id).toBe(xaiDefaultModelId)
	})

	// `custom-arn` is the settings UI's "use a custom ARN" option, not a model
	// id: without an ARN it must select the default model, never reach AWS.
	it("bedrock treats the custom-arn option without an ARN like an empty model id", () => {
		const settings = { apiModelId: "custom-arn" }

		expect(runtimeProviderRegistry.bedrock.resolveModel(settings).id).toBe(bedrockDefaultModelId)
		expect(runtimeProviderRegistry.bedrock.factory(settings).getModel().id).toBe(bedrockDefaultModelId)
		expect(runtimeProviderRegistry.bedrock.resolveModel({ apiModelId: "" }).id).toBe(bedrockDefaultModelId)
	})

	// DeepSeek's legacy Flash names are still accepted and served by
	// DeepSeek-V4.1-Flash: known ids, sent exactly as configured, with the info
	// of deepseek-flash.
	it.each(["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"])("deepseek knows the %s alias", (alias) => {
		const { id, info } = runtimeProviderRegistry.deepseek.resolveModel({ apiModelId: alias })

		expect(id).toBe(alias)
		expect(info).toEqual(deepSeekModels["deepseek-flash"])
	})

	// The retired names still resolve (the id is sent as configured) but carry
	// the deprecated flag, so the settings say the model is no longer available.
	it.each(["deepseek-chat", "deepseek-reasoner"])("deepseek resolves the retired %s as deprecated", (legacy) => {
		const { id, info } = runtimeProviderRegistry.deepseek.resolveModel({ apiModelId: legacy })

		expect(id).toBe(legacy)
		expect(info.deprecated).toBe(true)
	})

	it("lmstudio preloadModel does nothing when lmStudioModelId is missing or empty", async () => {
		lmStudioFetchers.hasLoadedFullDetails.mockClear()
		lmStudioFetchers.forceFullModelDetailsLoad.mockClear()

		await runtimeProviderRegistry.lmstudio.preloadModel!({})
		await runtimeProviderRegistry.lmstudio.preloadModel!({ lmStudioModelId: "" })

		expect(lmStudioFetchers.hasLoadedFullDetails).not.toHaveBeenCalled()
		expect(lmStudioFetchers.forceFullModelDetailsLoad).not.toHaveBeenCalled()
	})
})
