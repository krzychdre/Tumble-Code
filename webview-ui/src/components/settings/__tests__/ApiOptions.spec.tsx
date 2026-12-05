// npx vitest src/components/settings/__tests__/ApiOptions.spec.tsx

import { act, render, screen, fireEvent, within } from "@/utils/test-utils"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

import { type ModelInfo, type ProviderSettings, openAiModelInfoSaneDefaults } from "@tumble-code/types"
import {
	anthropicDefaultModelId,
	bedrockDefaultModelId,
	deepSeekDefaultModelId,
	geminiDefaultModelId,
	getSelectableProviderDefinitions,
	internationalZAiDefaultModelId,
	litellmDefaultModelId,
	mainlandZAiDefaultModelId,
	minimaxDefaultModelId,
	mistralDefaultModelId,
	moonshotDefaultModelId,
	openAiCodexDefaultModelId,
	openAiNativeDefaultModelId,
	openRouterDefaultModelId,
	qwenCodeDefaultModelId,
	vertexDefaultModelId,
	xaiDefaultModelId,
} from "@tumble-code/types"

import * as ExtensionStateContext from "@src/context/ExtensionStateContext"
const { ExtensionStateContextProvider } = ExtensionStateContext

import ApiOptions, { ApiOptionsProps } from "../ApiOptions"
import { LabeledCheckbox as RealLabeledCheckbox } from "@/components/ui/labeled-checkbox"
import { ThemedRadio as RealThemedRadio, ThemedRadioGroup as RealThemedRadioGroup } from "@/components/ui/themed-radio"
import { Input as RealInput } from "@/components/ui/input"

// Mock VSCode components
// Mock other components
vi.mock("@src/components/ui/labeled-checkbox", () => ({
	LabeledCheckbox: ({ children, checked, onChange, onCheckedChange }: any) => (
		<label data-testid={`checkbox-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}>
			<input
				type="checkbox"
				checked={checked}
				onChange={(e) => {
					onChange?.(e)
					onCheckedChange?.(e.target.checked)
				}}
				data-testid={`checkbox-input-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}
			/>
			{children}
		</label>
	),
}))

// Mock @shadcn/ui components
vi.mock("@/components/ui", () => ({
	// The real text field (a native input), not a stub.
	Input: (props: any) => <RealInput {...props} />,
	// The real checkbox (a native input), not a stub: only the barrel is mocked.
	LabeledCheckbox: (props: any) => <RealLabeledCheckbox {...props} />,
	// The real radio group (native radios), used by the model size control.
	ThemedRadioGroup: (props: any) => <RealThemedRadioGroup {...props} />,
	ThemedRadio: (props: any) => <RealThemedRadio {...props} />,
	Link: ({ children, ...props }: any) => <a {...props}>{children}</a>,
	Select: ({ children, value, onValueChange }: any) => (
		<div className="select-mock">
			<select value={value} onChange={(e) => onValueChange && onValueChange(e.target.value)}>
				{children}
			</select>
		</div>
	),
	SelectTrigger: ({ children }: any) => <div className="select-trigger-mock">{children}</div>,
	SelectValue: ({ children }: any) => <div className="select-value-mock">{children}</div>,
	SelectContent: ({ children }: any) => <div className="select-content-mock">{children}</div>,
	SelectItem: ({ children, value }: any) => (
		<option value={value} className="select-item-mock">
			{children}
		</option>
	),
	SelectSeparator: ({ children }: any) => <div className="select-separator-mock">{children}</div>,
	Button: ({ children, onClick, _variant, role, className }: any) => (
		<button onClick={onClick} className={`button-mock ${className || ""}`} role={role}>
			{children}
		</button>
	),
	StandardTooltip: ({ children, content }: any) => <div title={content}>{children}</div>,
	// Add missing components used by ModelPicker
	Command: ({ children }: any) => <div className="command-mock">{children}</div>,
	CommandEmpty: ({ children }: any) => <div className="command-empty-mock">{children}</div>,
	CommandGroup: ({ children }: any) => <div className="command-group-mock">{children}</div>,
	CommandInput: ({ value, onValueChange, placeholder, className, _ref }: any) => (
		<input
			value={value}
			onChange={(e) => onValueChange && onValueChange(e.target.value)}
			placeholder={placeholder}
			className={className}
		/>
	),
	CommandItem: ({ children, value, onSelect }: any) => (
		<div className="command-item-mock" onClick={() => onSelect && onSelect(value)}>
			{children}
		</div>
	),
	CommandList: ({ children }: any) => <div className="command-list-mock">{children}</div>,
	Popover: ({ children, _open, _onOpenChange }: any) => <div className="popover-mock">{children}</div>,
	PopoverContent: ({ children, _className }: any) => <div className="popover-content-mock">{children}</div>,
	PopoverTrigger: ({ children, _asChild }: any) => <div className="popover-trigger-mock">{children}</div>,
	Slider: ({ value, onChange }: any) => (
		<div data-testid="slider">
			<input type="range" value={value || 0} onChange={(e) => onChange(parseFloat(e.target.value))} />
		</div>
	),
	SearchableSelect: ({ value, onValueChange, options, placeholder, "data-testid": dataTestId }: any) => (
		<div className="searchable-select-mock" data-testid={dataTestId || "provider-popover-trigger"}>
			<select value={value} onChange={(e) => onValueChange && onValueChange(e.target.value)}>
				<option value="">{placeholder || "Select..."}</option>
				{options?.map((option: any) => (
					<option key={option.value} value={option.value}>
						{option.label}
					</option>
				))}
			</select>
		</div>
	),
	// Add Collapsible components
	Collapsible: ({ children, open }: any) => (
		<div className="collapsible-mock" data-open={open}>
			{children}
		</div>
	),
	CollapsibleTrigger: ({ children, className, onClick }: any) => (
		<div className={`collapsible-trigger-mock ${className || ""}`} onClick={onClick}>
			{children}
		</div>
	),
	CollapsibleContent: ({ children, className }: any) => (
		<div className={`collapsible-content-mock ${className || ""}`}>{children}</div>
	),
}))

vi.mock("../TemperatureControl", () => ({
	TemperatureControl: ({ value, onChange }: any) => (
		<div data-testid="temperature-control">
			<input
				type="range"
				value={value || 0}
				onChange={(e) => onChange(parseFloat(e.target.value))}
				min={0}
				max={2}
				step={0.1}
			/>
		</div>
	),
}))

vi.mock("../RateLimitSecondsControl", () => ({
	RateLimitSecondsControl: ({ value, onChange }: any) => (
		<div data-testid="rate-limit-seconds-control">
			<input
				type="range"
				value={value || 0}
				onChange={(e) => onChange(parseFloat(e.target.value))}
				min={0}
				max={60}
				step={1}
			/>
		</div>
	),
}))

// Mock TodoListSettingsControl for tests
vi.mock("../TodoListSettingsControl", () => ({
	TodoListSettingsControl: ({ todoListEnabled, onChange }: any) => (
		<div data-testid="todo-list-settings-control">
			<label>
				Enable todo list tool
				<input
					type="checkbox"
					checked={todoListEnabled}
					onChange={(e) => onChange("todoListEnabled", e.target.checked)}
				/>
			</label>
		</div>
	),
}))

// Mock ThinkingBudget component
vi.mock("../ThinkingBudget", () => ({
	ThinkingBudget: ({ modelInfo, apiConfiguration, setApiConfigurationField }: any) => {
		// Only render if model supports reasoning budget (thinking models)
		if (modelInfo?.supportsReasoningBudget || modelInfo?.requiredReasoningBudget) {
			return (
				<div data-testid="reasoning-budget">
					<div>Max Thinking Tokens</div>
					<input type="range" min={1024} max={100000} step={1024} />
				</div>
			)
		}

		if (modelInfo?.supportsReasoningEffort) {
			return (
				<div data-testid="reasoning-effort">
					<select
						value={apiConfiguration?.reasoningEffort || ""}
						onChange={(e) => setApiConfigurationField("reasoningEffort", e.target.value)}>
						<option value="">Select...</option>
						<option value="low">Low</option>
						<option value="medium">Medium</option>
						<option value="high">High</option>
					</select>
				</div>
			)
		}

		return null
	},
}))

// Mock LiteLLM provider for tests
vi.mock("../providers/LiteLLM", () => ({
	LiteLLM: ({ apiConfiguration, setApiConfigurationField }: any) => (
		<div data-testid="litellm-provider">
			<input
				data-testid="litellm-base-url"
				type="text"
				value={apiConfiguration.litellmBaseUrl || ""}
				onChange={(e) => setApiConfigurationField("litellmBaseUrl", e.target.value)}
				placeholder="Base URL"
			/>
			<input
				data-testid="litellm-api-key"
				type="password"
				value={apiConfiguration.litellmApiKey || ""}
				onChange={(e) => setApiConfigurationField("litellmApiKey", e.target.value)}
				placeholder="API Key"
			/>
			<button data-testid="litellm-refresh-models">Refresh Models</button>
		</div>
	),
}))

vi.mock("@src/hooks/models/useSelectedModel", () => ({
	useSelectedModel: vi.fn((apiConfiguration: ProviderSettings) => {
		if (apiConfiguration.apiModelId === "api6-unknown-model") {
			return {
				provider: apiConfiguration.apiProvider,
				id: apiConfiguration.apiModelId,
				info: { contextWindow: 4000, supportsPromptCache: true },
				isUnknownModel: true,
			}
		}

		if (apiConfiguration.apiModelId === "pro-mode-model") {
			return {
				provider: apiConfiguration.apiProvider,
				info: { contextWindow: 4000, supportsPromptCache: true, supportsReasoningModePro: true },
			}
		}

		if (apiConfiguration.apiModelId === "no-temperature-model") {
			return {
				provider: apiConfiguration.apiProvider,
				info: { contextWindow: 4000, supportsPromptCache: true, supportsTemperature: false },
			}
		}

		if (apiConfiguration.apiModelId?.includes("thinking")) {
			const info: ModelInfo = {
				contextWindow: 4000,
				maxTokens: 128000,
				supportsPromptCache: true,
				requiredReasoningBudget: true,
				supportsReasoningBudget: true,
			}

			return {
				provider: apiConfiguration.apiProvider,
				info,
			}
		} else {
			const info: ModelInfo = { contextWindow: 4000, supportsPromptCache: true }

			return {
				provider: apiConfiguration.apiProvider,
				info,
			}
		}
	}),
}))

const renderApiOptions = (props: Partial<ApiOptionsProps> = {}) => {
	const queryClient = new QueryClient()

	render(
		<ExtensionStateContextProvider>
			<QueryClientProvider client={queryClient}>
				<ApiOptions
					errorMessage={undefined}
					setErrorMessage={() => {}}
					uriScheme={undefined}
					apiConfiguration={{}}
					setApiConfigurationField={() => {}}
					{...props}
				/>
			</QueryClientProvider>
		</ExtensionStateContextProvider>,
	)
}

describe("ApiOptions", () => {
	// Owner decision 5: an unknown model id is used as is; the settings warn.
	it("warns when the selected model id is not in the provider's model list", () => {
		renderApiOptions({ apiConfiguration: { apiProvider: "xai", apiModelId: "api6-unknown-model" } })

		expect(screen.getByTestId("unknown-model-warning")).toBeInTheDocument()
	})

	// The OpenAI-compatible form owns the custom headers; ApiOptions used to mirror them and write
	// a normalized copy back after a debounce, a second writer of the same field.
	it("never writes openAiHeaders itself", () => {
		vi.useFakeTimers()
		try {
			const setApiConfigurationField = vi.fn()
			renderApiOptions({
				apiConfiguration: {
					apiProvider: "xai",
					apiModelId: "grok-4.6",
					openAiHeaders: { " X-Untrimmed ": "1" },
				},
				setApiConfigurationField,
			})
			act(() => {
				vi.advanceTimersByTime(1000)
			})
			expect(setApiConfigurationField.mock.calls.filter(([field]) => field === "openAiHeaders")).toEqual([])
		} finally {
			vi.useRealTimers()
		}
	})

	it("shows no unknown-model warning for a listed model", () => {
		renderApiOptions({ apiConfiguration: { apiProvider: "xai", apiModelId: "grok-4.6" } })

		expect(screen.queryByTestId("unknown-model-warning")).not.toBeInTheDocument()
	})

	it("resets model to provider default when switching to openai-codex with an invalid prior apiModelId", () => {
		const mockSetApiConfigurationField = vi.fn()

		renderApiOptions({
			apiConfiguration: {
				apiProvider: "anthropic",
				// Simulate a previously-selected model ID from another provider.
				// When switching to OpenAI - ChatGPT Plus/Pro, this is invalid and should be reset.
				apiModelId: "claude-3-5-sonnet-20241022",
			},
			setApiConfigurationField: mockSetApiConfigurationField,
		})

		const providerSelectContainer = screen.getByTestId("provider-select")
		const providerSelect = providerSelectContainer.querySelector("select") as HTMLSelectElement
		expect(providerSelect).toBeInTheDocument()

		fireEvent.change(providerSelect, { target: { value: "openai-codex" } })

		// Provider is updated
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("apiProvider", "openai-codex")
		// Model is reset to the provider default since the previous value is invalid for this provider
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("apiModelId", openAiCodexDefaultModelId, false)
	})

	it("shows temperature and rate limit controls by default", () => {
		renderApiOptions({
			apiConfiguration: {},
		})
		expect(screen.getByTestId("temperature-control")).toBeInTheDocument()
		expect(screen.getByTestId("rate-limit-seconds-control")).toBeInTheDocument()
	})

	// The handlers of Claude on Anthropic and Vertex send no temperature; their model info says so.
	it("hides the temperature control for a model that takes no temperature", () => {
		renderApiOptions({ apiConfiguration: { apiProvider: "anthropic", apiModelId: "no-temperature-model" } })
		expect(screen.queryByTestId("temperature-control")).not.toBeInTheDocument()
		expect(screen.getByTestId("rate-limit-seconds-control")).toBeInTheDocument()
	})

	it("writes the profile's max concurrent requests through setApiConfigurationField", () => {
		const setApiConfigurationField = vi.fn()
		renderApiOptions({ apiConfiguration: { maxConcurrentRequests: 2 }, setApiConfigurationField })

		const input = screen.getByTestId("max-concurrent-requests-input")
		expect(input).toHaveValue("2")

		fireEvent.change(input, { target: { value: "4" } })
		expect(setApiConfigurationField).toHaveBeenCalledWith("maxConcurrentRequests", 4)

		fireEvent.change(input, { target: { value: "" } })
		expect(setApiConfigurationField).toHaveBeenLastCalledWith("maxConcurrentRequests", undefined)
	})

	it.each([
		["strictTools", "settings:advanced.strictTools.label", undefined, false, true],
		["strictTools", "settings:advanced.strictTools.label", true, true, false],
		["reasoningModePro", "settings:providers.reasoningModePro.label", undefined, false, true],
		["reasoningModePro", "settings:providers.reasoningModePro.label", true, true, false],
	] as const)(
		"shows the %s checkbox (label %s) for the value %s and writes its toggle",
		(field, name, value, checked, written) => {
			const setApiConfigurationField = vi.fn()
			renderApiOptions({
				apiConfiguration: { apiModelId: "pro-mode-model", [field]: value },
				setApiConfigurationField,
			})

			const checkbox = screen.getByRole("checkbox", { name })
			expect((checkbox as HTMLInputElement).checked).toBe(checked)

			fireEvent.click(checkbox)
			expect(setApiConfigurationField).toHaveBeenLastCalledWith(field, written)
		},
	)

	it("hides the pro reasoning checkbox for a model without pro mode", () => {
		renderApiOptions({ apiConfiguration: { reasoningModePro: true } })
		expect(
			screen.queryByRole("checkbox", { name: "settings:providers.reasoningModePro.label" }),
		).not.toBeInTheDocument()
	})

	it("hides all controls when fromWelcomeView is true", () => {
		renderApiOptions({ fromWelcomeView: true })
		expect(screen.queryByTestId("temperature-control")).not.toBeInTheDocument()
		expect(screen.queryByTestId("rate-limit-seconds-control")).not.toBeInTheDocument()
		expect(screen.queryByTestId("max-concurrent-requests-input")).not.toBeInTheDocument()
	})

	describe("thinking functionality", () => {
		it("should show ThinkingBudget for Anthropic models that support thinking", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: "anthropic",
					apiModelId: "claude-3-7-sonnet-20250219:thinking",
				},
			})

			expect(screen.getByTestId("reasoning-budget")).toBeInTheDocument()
		})

		it("should show ThinkingBudget for Vertex models that support thinking", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: "vertex",
					apiModelId: "claude-3-7-sonnet@20250219:thinking",
				},
			})

			expect(screen.getByTestId("reasoning-budget")).toBeInTheDocument()
		})

		it("should not show ThinkingBudget for models that don't support thinking", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: "anthropic",
					apiModelId: "claude-3-opus-20240229",
				},
			})

			expect(screen.queryByTestId("reasoning-budget")).not.toBeInTheDocument()
		})

		// Note: We don't need to test the actual ThinkingBudget component functionality here
		// since we have separate tests for that component. We just need to verify that
		// it's included in the ApiOptions component when appropriate.
	})
	it("filters providers by search input and shows no match message when appropriate", () => {
		renderApiOptions({
			apiConfiguration: {},
			setApiConfigurationField: () => {},
		})

		// The SearchableSelect mock renders inside a div with the test id
		const providerSelectContainer = screen.getByTestId("provider-select")
		expect(providerSelectContainer).toBeInTheDocument()

		// Get the actual select element inside the container
		const providerSelect = providerSelectContainer.querySelector("select") as HTMLSelectElement
		expect(providerSelect).toBeInTheDocument()

		// Check that we have options
		const options = providerSelect.querySelectorAll("option")
		expect(options.length).toBeGreaterThan(1) // Should have placeholder + actual options

		// Check that OpenAI option exists
		const optionTexts = Array.from(options).map((opt) => opt.textContent)
		expect(optionTexts).toContain("OpenAI")
		expect(optionTexts).toContain("Anthropic")

		// Note: The mock doesn't implement search functionality, so we're just verifying
		// that the select element is rendered with the expected options
	})

	describe("OpenAI provider tests", () => {
		it("removes reasoningEffort from openAiCustomModelInfo when unchecked", () => {
			const mockSetApiConfigurationField = vi.fn()
			const initialConfig = {
				apiProvider: "openai" as const,
				enableReasoningEffort: true,
				openAiCustomModelInfo: {
					...openAiModelInfoSaneDefaults, // Start with defaults
					reasoningEffort: "low" as const, // Set an initial value
				},
				// Add other necessary default fields for openai provider if needed
			}

			renderApiOptions({
				apiConfiguration: initialConfig,
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			// Find the checkbox by its test ID instead of label text
			// This is more reliable than using the label text which might be affected by translations
			const checkbox =
				screen.getByTestId("checkbox-input-settings:providers.setreasoninglevel") ||
				screen.getByTestId("checkbox-input-set-reasoning-level")

			// Simulate unchecking the checkbox
			fireEvent.click(checkbox)

			// 1. Check if enableReasoningEffort was set to false
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("enableReasoningEffort", false)

			// 2. Check if openAiCustomModelInfo was updated
			const updateCall = mockSetApiConfigurationField.mock.calls.find(
				(call) => call[0] === "openAiCustomModelInfo",
			)
			expect(updateCall).toBeDefined()

			// 3. Check if reasoningEffort property is absent in the updated info
			const updatedInfo = updateCall![1]
			expect(updatedInfo).not.toHaveProperty("reasoningEffort")

			// Optional: Check if other properties were preserved (example)
			expect(updatedInfo).toHaveProperty("contextWindow", openAiModelInfoSaneDefaults.contextWindow)
		})

		it("does not render ReasoningEffort component when initially disabled", () => {
			const mockSetApiConfigurationField = vi.fn()
			const initialConfig = {
				apiProvider: "openai" as const,
				enableReasoningEffort: false, // Initially disabled
				openAiCustomModelInfo: {
					...openAiModelInfoSaneDefaults,
				},
			}

			renderApiOptions({
				apiConfiguration: initialConfig,
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			// Check that the ReasoningEffort select component is not rendered.
			expect(screen.queryByTestId("reasoning-effort")).not.toBeInTheDocument()
		})

		it("renders ReasoningEffort component and sets flag when checkbox is checked", () => {
			const mockSetApiConfigurationField = vi.fn()
			const initialConfig = {
				apiProvider: "openai" as const,
				enableReasoningEffort: false, // Initially disabled
				openAiCustomModelInfo: {
					...openAiModelInfoSaneDefaults,
				},
			}

			renderApiOptions({
				apiConfiguration: initialConfig,
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			const checkbox = screen.getByTestId("checkbox-input-settings:providers.setreasoninglevel")

			// Simulate checking the checkbox
			fireEvent.click(checkbox)

			// 1. Check if enableReasoningEffort was set to true
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("enableReasoningEffort", true)

			// We can't directly test the rendering of the ReasoningEffort component after the state change
			// without a more complex setup involving state management mocks or re-rendering.
			// However, we've tested the state update call.
		})

		it("updates reasoningEffort in openAiCustomModelInfo when select value changes", () => {
			const mockSetApiConfigurationField = vi.fn()
			const initialConfig = {
				apiProvider: "openai" as const,
				enableReasoningEffort: true, // Initially enabled
				openAiCustomModelInfo: {
					...openAiModelInfoSaneDefaults,
					reasoningEffort: "low" as const,
				},
			}

			renderApiOptions({
				apiConfiguration: initialConfig,
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			// Find the reasoning effort select among all comboboxes by its current value
			// const allSelects = screen.getAllByRole("combobox") as HTMLSelectElement[]
			// const reasoningSelect = allSelects.find(
			// 	(el) => el.value === initialConfig.openAiCustomModelInfo.reasoningEffort,
			// )
			// expect(reasoningSelect).toBeDefined()
			const selectContainer = screen.getByTestId("reasoning-effort")
			expect(selectContainer).toBeInTheDocument()

			const reasoningSelect = within(selectContainer).getByRole("combobox")
			expect(reasoningSelect).toHaveValue("low")

			// Simulate changing the reasoning effort to 'high'
			fireEvent.change(reasoningSelect, { target: { value: "high" } })

			// Check if setApiConfigurationField was called correctly for openAiCustomModelInfo
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith(
				"openAiCustomModelInfo",
				expect.objectContaining({ reasoningEffort: "high" }),
			)

			// Check that other properties were preserved
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith(
				"openAiCustomModelInfo",
				expect.objectContaining({
					contextWindow: openAiModelInfoSaneDefaults.contextWindow,
				}),
			)
		})
	})

	describe("LiteLLM provider tests", () => {
		it("renders LiteLLM component when provider is selected", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: "litellm",
					litellmBaseUrl: "http://localhost:4000",
					litellmApiKey: "test-key",
				},
			})

			expect(screen.getByTestId("litellm-provider")).toBeInTheDocument()
			expect(screen.getByTestId("litellm-base-url")).toHaveValue("http://localhost:4000")
			expect(screen.getByTestId("litellm-api-key")).toHaveValue("test-key")
			expect(screen.getByTestId("temperature-control")).toBeInTheDocument()
			expect(screen.getByTestId("rate-limit-seconds-control")).toBeInTheDocument()
		})

		it("calls setApiConfigurationField when LiteLLM inputs change", () => {
			const mockSetApiConfigurationField = vi.fn()
			renderApiOptions({
				apiConfiguration: {
					apiProvider: "litellm",
				},
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			const baseUrlInput = screen.getByTestId("litellm-base-url")
			const apiKeyInput = screen.getByTestId("litellm-api-key")

			fireEvent.change(baseUrlInput, { target: { value: "http://new-url:8000" } })
			fireEvent.change(apiKeyInput, { target: { value: "new-api-key" } })

			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("litellmBaseUrl", "http://new-url:8000")
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("litellmApiKey", "new-api-key")
		})

		it("shows refresh models button for LiteLLM", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: "litellm",
					litellmBaseUrl: "http://localhost:4000",
					litellmApiKey: "test-key",
				},
			})

			expect(screen.getByTestId("litellm-refresh-models")).toBeInTheDocument()
		})

		it("does not render LiteLLM component when other provider is selected", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: "anthropic",
				},
			})

			expect(screen.queryByTestId("litellm-provider")).not.toBeInTheDocument()
		})
	})

	it("renders retired provider message and hides provider-specific forms", () => {
		renderApiOptions({
			apiConfiguration: {
				apiProvider: "groq",
			},
		})

		expect(screen.getByTestId("unavailable-provider-message")).toHaveTextContent(
			"settings:providers.retiredProviderMessage",
		)
		expect(screen.queryByTestId("litellm-provider")).not.toBeInTheDocument()
	})

	it("renders a preserved unknown-provider message and hides provider-specific forms", () => {
		renderApiOptions({
			apiConfiguration: {
				apiProvider: "future-provider",
			} as unknown as ProviderSettings,
		})

		expect(screen.getByTestId("unavailable-provider-message")).toHaveTextContent(
			"Provider “future-provider” is not supported by this version. Its saved settings were preserved",
		)
		expect(screen.queryByTestId("litellm-provider")).not.toBeInTheDocument()
	})

	// Characterization (S4): the model field each provider switch initializes, and the docs page
	// each provider links to. Pinned before the per-provider maps in ApiOptions were derived from
	// the provider tables in packages/types.
	describe("provider switch (characterization)", () => {
		const switchTo = (provider: string, apiConfiguration: ProviderSettings = {}) => {
			const setApiConfigurationField = vi.fn()
			renderApiOptions({ apiConfiguration, setApiConfigurationField })
			const providerSelect = screen.getByTestId("provider-select").querySelector("select") as HTMLSelectElement
			fireEvent.change(providerSelect, { target: { value: provider } })
			expect(setApiConfigurationField).toHaveBeenCalledWith("apiProvider", provider)
			return setApiConfigurationField.mock.calls.filter(([field]) => field !== "apiProvider")
		}

		const expectedModelInit: Record<string, [keyof ProviderSettings, string] | null> = {
			anthropic: ["apiModelId", anthropicDefaultModelId],
			bedrock: ["apiModelId", bedrockDefaultModelId],
			deepseek: ["apiModelId", deepSeekDefaultModelId],
			gemini: ["apiModelId", geminiDefaultModelId],
			litellm: ["litellmModelId", litellmDefaultModelId],
			lmstudio: null,
			minimax: ["apiModelId", minimaxDefaultModelId],
			mistral: ["apiModelId", mistralDefaultModelId],
			moonshot: ["apiModelId", moonshotDefaultModelId],
			ollama: null,
			openai: null,
			"openai-codex": ["apiModelId", openAiCodexDefaultModelId],
			"openai-native": ["apiModelId", openAiNativeDefaultModelId],
			openrouter: ["openRouterModelId", openRouterDefaultModelId],
			"qwen-code": ["apiModelId", qwenCodeDefaultModelId],
			vertex: ["apiModelId", vertexDefaultModelId],
			"vscode-lm": null,
			xai: ["apiModelId", xaiDefaultModelId],
			zai: ["apiModelId", internationalZAiDefaultModelId],
		}

		it("covers every selectable provider", () => {
			expect(Object.keys(expectedModelInit).sort()).toEqual(
				getSelectableProviderDefinitions()
					.map(({ id }) => id)
					.sort(),
			)
		})

		it.each(Object.entries(expectedModelInit))(
			"switching to %s with no model set initializes %j",
			(provider, expected) => {
				expect(switchTo(provider)).toEqual(expected ? [[expected[0], expected[1], false]] : [])
			},
		)

		it("uses the mainland Z.ai default on the China coding line", () => {
			expect(switchTo("zai", { zaiApiLine: "china_coding" })).toEqual([
				["apiModelId", mainlandZAiDefaultModelId, false],
			])
		})

		it("keeps a model id that the new provider lists", () => {
			expect(switchTo("xai", { apiModelId: xaiDefaultModelId })).toEqual([])
		})

		it("keeps any model id for a provider with a fetched model list", () => {
			expect(switchTo("openrouter", { openRouterModelId: "some/other-model" })).toEqual([])
		})
	})

	it("does not reintroduce retired providers into active provider options", () => {
		renderApiOptions({
			apiConfiguration: {
				apiProvider: "groq",
			},
		})

		const providerSelectContainer = screen.getByTestId("provider-select")
		const providerSelect = providerSelectContainer.querySelector("select") as HTMLSelectElement
		const providerOptions = Array.from(providerSelect.querySelectorAll("option")).map((option) => option.value)

		expect(providerOptions).not.toContain("groq")
	})
})
