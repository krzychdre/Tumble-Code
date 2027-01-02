import React from "react"
import { render, screen, fireEvent, act } from "@/utils/test-utils"
import { OpenAICompatible } from "../OpenAICompatible"
import { ProviderSettings, ProviderSettingsWithId } from "@tumble-code/types"
import { Input as RealInput } from "@/components/ui/input"

const mockPostMessage = vi.hoisted(() => vi.fn())
vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: mockPostMessage,
	},
}))

// Mock the checkbox (LabeledCheckbox)
vi.mock("@src/components/ui/labeled-checkbox", () => ({
	LabeledCheckbox: ({ children, checked, onChange, onCheckedChange }: any) => (
		<label data-testid={`checkbox-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}>
			<input
				type="checkbox"
				checked={checked}
				onChange={(e) => {
					onChange?.(e)
					onCheckedChange?.(!checked) // Toggle the checked state
				}}
				data-testid={`checkbox-input-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}
			/>
			{children}
		</label>
	),
}))

// Mock the VSCodeTextField component
// Mock the translation hook
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
	}),
}))

// Mock the UI components
vi.mock("@src/components/ui", () => ({
	// The real text field (a native input), not a stub.
	Input: (props: any) => <RealInput {...props} />,
	Button: ({ children, onClick, disabled, "aria-label": ariaLabel }: any) => (
		<button onClick={onClick} disabled={disabled} aria-label={ariaLabel}>
			{children}
		</button>
	),
	StandardTooltip: ({ children, content }: any) => <div title={content}>{children}</div>,
}))

// Mock other components
// Shows the default model id it is given (the picker writes it into an empty profile).
vi.mock("../../ModelPicker", () => ({
	ModelPicker: ({ defaultModelId }: any) => (
		<div data-testid="model-picker" data-default-model-id={defaultModelId}>
			Model Picker
		</div>
	),
}))

// Lists the reasoning effort options it is offered.
vi.mock("../../ThinkingBudget", () => ({
	ThinkingBudget: ({ modelInfo }: any) => (
		<div data-testid="thinking-budget">{modelInfo?.supportsReasoningEffort?.join(",")}</div>
	),
}))

// Mock react-use
vi.mock("react-use", () => ({
	useEvent: vi.fn(),
}))

describe("OpenAICompatible Component - includeMaxTokens checkbox", () => {
	const mockSetApiConfigurationField = vi.fn()
	const mockOrganizationAllowList = {
		allowAll: true,
		providers: {},
	}

	beforeEach(() => {
		vi.clearAllMocks()
	})

	describe("Checkbox Rendering", () => {
		it("should render the includeMaxTokens checkbox", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Check that the checkbox is rendered
			const checkbox = screen.getByTestId("checkbox-settings:includemaxoutputtokens")
			expect(checkbox).toBeInTheDocument()

			// Check that the description text is rendered
			expect(screen.getByText("settings:includeMaxOutputTokensDescription")).toBeInTheDocument()
		})

		it("should render the checkbox with correct translation keys", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Check that the correct translation key is used for the label
			expect(screen.getByText("settings:includeMaxOutputTokens")).toBeInTheDocument()

			// Check that the correct translation key is used for the description
			expect(screen.getByText("settings:includeMaxOutputTokensDescription")).toBeInTheDocument()
		})
	})

	describe("Initial State", () => {
		it("should show checkbox as checked when includeMaxTokens is true", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).toBeChecked()
		})

		it("should show checkbox as unchecked when includeMaxTokens is false", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: false,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).not.toBeChecked()
		})

		it("should default to unchecked when includeMaxTokens is undefined", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				// includeMaxTokens is not defined
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).not.toBeChecked()
		})

		it("should default to unchecked when includeMaxTokens is null", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: null as any,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).not.toBeChecked()
		})
	})

	describe("User Interaction", () => {
		it("should call handleInputChange with correct parameters when checkbox is clicked from checked to unchecked", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			fireEvent.click(checkboxInput)

			// Verify setApiConfigurationField was called with correct parameters
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("includeMaxTokens", false)
		})

		it("should call handleInputChange with correct parameters when checkbox is clicked from unchecked to checked", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: false,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			const checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			fireEvent.click(checkboxInput)

			// Verify setApiConfigurationField was called with correct parameters
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("includeMaxTokens", true)
		})
	})

	describe("Component Updates", () => {
		it("should update checkbox state when apiConfiguration changes", () => {
			const apiConfigurationInitial: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			const { rerender } = render(
				<OpenAICompatible
					apiConfiguration={apiConfigurationInitial as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Verify initial state
			let checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).toBeChecked()

			// Update with new configuration
			const apiConfigurationUpdated: Partial<ProviderSettings> = {
				includeMaxTokens: false,
			}

			rerender(
				<OpenAICompatible
					apiConfiguration={apiConfigurationUpdated as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Verify updated state
			checkboxInput = screen.getByTestId("checkbox-input-settings:includemaxoutputtokens")
			expect(checkboxInput).not.toBeChecked()
		})
	})

	describe("UI Structure", () => {
		it("should render the checkbox with description in correct structure", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				includeMaxTokens: true,
			}

			render(
				<OpenAICompatible
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
					organizationAllowList={mockOrganizationAllowList}
				/>,
			)

			// Check that the checkbox and description are in a div container
			const checkbox = screen.getByTestId("checkbox-settings:includemaxoutputtokens")
			const parentDiv = checkbox.closest("div")
			expect(parentDiv).toBeInTheDocument()

			// Check that the description has the correct styling classes
			const description = screen.getByText("settings:includeMaxOutputTokensDescription")
			expect(description).toHaveClass("text-sm", "text-vscode-descriptionForeground", "ml-6")
		})
	})
})

const setField = vi.fn()

const renderWith = (apiConfiguration: Partial<ProviderSettings>) =>
	render(
		<OpenAICompatible
			apiConfiguration={apiConfiguration as ProviderSettings}
			setApiConfigurationField={setField}
			organizationAllowList={{ allowAll: true, providers: {} }}
		/>,
	)

describe("OpenAICompatible Component - reasoning", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("gives the model picker no default model, so an empty profile is not filled with one", () => {
		// An OpenAI-compatible endpoint has no common model; the user names one.
		renderWith({})

		expect(screen.getByTestId("model-picker").getAttribute("data-default-model-id")).toBe("")
	})

	it("renders the return-reasoning checkbox with its description, unchecked by default", () => {
		renderWith({})

		expect(screen.getByTestId("checkbox-input-settings:providers.preservereasoning.label")).not.toBeChecked()
		expect(screen.getByText("settings:providers.preserveReasoning.description")).toBeInTheDocument()
	})

	it("reflects openAiPreserveReasoning", () => {
		renderWith({ openAiPreserveReasoning: true })

		expect(screen.getByTestId("checkbox-input-settings:providers.preservereasoning.label")).toBeChecked()
	})

	it("writes openAiPreserveReasoning when toggled", () => {
		renderWith({ openAiPreserveReasoning: false })

		fireEvent.click(screen.getByTestId("checkbox-input-settings:providers.preservereasoning.label"))

		expect(setField).toHaveBeenCalledWith("openAiPreserveReasoning", true)
	})

	it("hides the trim-old-reasoning checkbox while reasoning is not returned", () => {
		renderWith({ openAiPreserveReasoning: false, openAiTrimOldReasoning: true })

		expect(screen.queryByTestId("checkbox-input-settings:providers.trimoldreasoning.label")).not.toBeInTheDocument()
		expect(screen.queryByText("settings:providers.trimOldReasoning.description")).not.toBeInTheDocument()
	})

	it("shows the trim-old-reasoning checkbox, unchecked by default, once reasoning is returned", () => {
		renderWith({ openAiPreserveReasoning: true })

		expect(screen.getByTestId("checkbox-input-settings:providers.trimoldreasoning.label")).not.toBeChecked()
		expect(screen.getByText("settings:providers.trimOldReasoning.description")).toBeInTheDocument()
	})

	it("writes openAiTrimOldReasoning when toggled", () => {
		renderWith({ openAiPreserveReasoning: true, openAiTrimOldReasoning: false })

		fireEvent.click(screen.getByTestId("checkbox-input-settings:providers.trimoldreasoning.label"))

		expect(setField).toHaveBeenCalledWith("openAiTrimOldReasoning", true)
	})

	it("offers the max reasoning effort", () => {
		renderWith({ enableReasoningEffort: true })

		expect(screen.getByTestId("thinking-budget")).toHaveTextContent("low,medium,high,xhigh,max")
	})

	it("no longer offers the R1 format setting", () => {
		renderWith({})

		expect(screen.queryByText("settings:modelInfo.enableR1Format")).not.toBeInTheDocument()
	})
})

describe("OpenAICompatible Component - image limits", () => {
	const LABELS = ["maxImageTokens", "imagePatchSize", "maxImagesPerRequest"].map(
		(key) => `settings:providers.customModel.imageLimits.${key}.label`,
	)
	const info = { contextWindow: 128_000, supportsPromptCache: false }

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("hides the image limit fields while the model takes no images", () => {
		renderWith({ openAiCustomModelInfo: { ...info, supportsImages: false, maxImageTokens: 1024 } })

		for (const label of LABELS) {
			expect(screen.queryByLabelText(label)).not.toBeInTheDocument()
		}
	})

	it("shows the image limits and writes a typed positive integer, or unsets the field", () => {
		const custom = { ...info, supportsImages: true, maxImageTokens: 1024, imagePatchSize: 42 }
		renderWith({ openAiCustomModelInfo: custom })

		expect(LABELS.map((label) => (screen.getByLabelText(label) as HTMLInputElement).value)).toEqual([
			"1024",
			"42",
			"",
		])

		fireEvent.change(screen.getByLabelText(LABELS[2]), { target: { value: "8" } })
		expect(setField).toHaveBeenLastCalledWith("openAiCustomModelInfo", { ...custom, maxImagesPerRequest: 8 })

		fireEvent.change(screen.getByLabelText(LABELS[0]), { target: { value: "0" } })
		expect(setField).toHaveBeenLastCalledWith("openAiCustomModelInfo", { ...custom, maxImageTokens: undefined })
	})
})

describe("OpenAICompatible Component - detect from server", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("disables the Detect button when openAiBaseUrl is empty", () => {
		renderWith({ openAiBaseUrl: "   " })

		expect(
			screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }),
		).toBeDisabled()
	})

	it("posts probeOpenAiCompatibleServer and merges contextWindow and supportsImages on matching result", () => {
		const existing = {
			contextWindow: 128_000,
			maxTokens: 4096,
			supportsPromptCache: true,
			inputPrice: 1.5,
		}

		renderWith({
			openAiBaseUrl: "http://localhost:8080/v1",
			openAiApiKey: "secret",
			openAiModelId: "qwen3-vl",
			openAiHeaders: { "X-Team": "local" },
			openAiCustomModelInfo: existing,
		})

		fireEvent.click(screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }))

		const probeCalls = mockPostMessage.mock.calls.filter(([msg]) => msg?.type === "probeOpenAiCompatibleServer")
		expect(probeCalls).toHaveLength(1)
		const posted = probeCalls[0][0]
		expect(posted).toMatchObject({
			type: "probeOpenAiCompatibleServer",
			openAiServerProbeRequest: {
				baseUrl: "http://localhost:8080/v1",
				apiKey: "secret",
				modelId: "qwen3-vl",
				headers: { "X-Team": "local" },
			},
		})
		const requestId = posted.openAiServerProbeRequest.requestId
		expect(typeof requestId).toBe("string")
		expect(requestId.length).toBeGreaterThan(0)

		// Unrelated requestId should be ignored
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "openAiCompatibleServerProbeResult",
						openAiServerProbeResult: {
							requestId: "other-id",
							ok: true,
							contextWindow: 999,
							supportsImages: false,
						},
					},
				}),
			)
		})
		expect(setField).not.toHaveBeenCalled()

		// Matching requestId merges into existing draft without overwriting other fields
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "openAiCompatibleServerProbeResult",
						openAiServerProbeResult: {
							requestId,
							ok: true,
							contextWindow: 32768,
							supportsImages: true,
							serverKind: "llama.cpp",
						},
					},
				}),
			)
		})

		expect(setField).toHaveBeenCalledWith("openAiCustomModelInfo", {
			...existing,
			contextWindow: 32768,
			supportsImages: true,
		})
		expect(screen.getByText("settings:providers.customModel.detectFromServer.detected")).toBeInTheDocument()
	})

	it("resets probe status to idle and ignores stale in-flight replies when switching profiles", () => {
		const profileA: ProviderSettingsWithId = {
			id: "profile-a",
			openAiBaseUrl: "http://localhost:8080/v1",
			openAiModelId: "model-a",
		}
		const profileB: ProviderSettingsWithId = {
			id: "profile-b",
			openAiBaseUrl: "http://localhost:8080/v1",
			openAiModelId: "model-b",
		}

		const { rerender } = render(
			<OpenAICompatible
				apiConfiguration={profileA}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		fireEvent.click(screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }))
		expect(
			screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.detecting" }),
		).toBeDisabled()

		const requestId = mockPostMessage.mock.calls.find(([msg]) => msg?.type === "probeOpenAiCompatibleServer")?.[0]
			.openAiServerProbeRequest.requestId

		rerender(
			<OpenAICompatible
				apiConfiguration={profileB}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		expect(
			screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }),
		).not.toBeDisabled()

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "openAiCompatibleServerProbeResult",
						openAiServerProbeResult: {
							requestId,
							ok: true,
							contextWindow: 65536,
							supportsImages: true,
						},
					},
				}),
			)
		})

		expect(setField).not.toHaveBeenCalled()
		expect(screen.queryByText("settings:providers.customModel.detectFromServer.detected")).not.toBeInTheDocument()
	})

	it("resets probe status to idle and ignores stale replies when openAiBaseUrl changes", () => {
		const { rerender } = render(
			<OpenAICompatible
				apiConfiguration={{ openAiBaseUrl: "http://localhost:8080/v1" }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		fireEvent.click(screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }))
		const requestId = mockPostMessage.mock.calls.find(([msg]) => msg?.type === "probeOpenAiCompatibleServer")?.[0]
			.openAiServerProbeRequest.requestId

		rerender(
			<OpenAICompatible
				apiConfiguration={{ openAiBaseUrl: "http://localhost:9090/v1" }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		expect(
			screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }),
		).not.toBeDisabled()

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "openAiCompatibleServerProbeResult",
						openAiServerProbeResult: {
							requestId,
							ok: true,
							contextWindow: 32768,
							supportsImages: false,
						},
					},
				}),
			)
		})

		expect(setField).not.toHaveBeenCalled()
		expect(screen.queryByText("settings:providers.customModel.detectFromServer.detected")).not.toBeInTheDocument()
	})

	it("clears a completed detected status when openAiBaseUrl changes", () => {
		const { rerender } = render(
			<OpenAICompatible
				apiConfiguration={{ openAiBaseUrl: "http://localhost:8080/v1" }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		fireEvent.click(screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }))
		const requestId = mockPostMessage.mock.calls.find(([msg]) => msg?.type === "probeOpenAiCompatibleServer")?.[0]
			.openAiServerProbeRequest.requestId

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "openAiCompatibleServerProbeResult",
						openAiServerProbeResult: {
							requestId,
							ok: true,
							contextWindow: 32768,
						},
					},
				}),
			)
		})

		expect(screen.getByText("settings:providers.customModel.detectFromServer.detected")).toBeInTheDocument()

		rerender(
			<OpenAICompatible
				apiConfiguration={{ openAiBaseUrl: "http://localhost:1234/v1" }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		expect(screen.queryByText("settings:providers.customModel.detectFromServer.detected")).not.toBeInTheDocument()
	})

	it("populates empty openAiModelId from detectedModelId even without capability metadata", () => {
		renderWith({
			openAiBaseUrl: "http://localhost:8080/v1",
			openAiModelId: "   ",
		})

		fireEvent.click(screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }))
		const requestId = mockPostMessage.mock.calls.find(([msg]) => msg?.type === "probeOpenAiCompatibleServer")?.[0]
			.openAiServerProbeRequest.requestId

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "openAiCompatibleServerProbeResult",
						openAiServerProbeResult: {
							requestId,
							ok: true,
							detectedModelId: "qwen2.5-vl",
							serverKind: "vllm",
						},
					},
				}),
			)
		})

		expect(setField).toHaveBeenCalledTimes(1)
		expect(setField).toHaveBeenCalledWith("openAiModelId", "qwen2.5-vl")
		expect(screen.getByText("settings:providers.customModel.detectFromServer.detected")).toBeInTheDocument()
		expect(screen.queryByText("settings:providers.customModel.detectFromServer.noMetadata")).not.toBeInTheDocument()
	})

	it("populates empty openAiModelId alongside capability metadata", () => {
		const existing = { contextWindow: 8192, supportsPromptCache: false }
		renderWith({
			openAiBaseUrl: "http://localhost:8080/v1",
			openAiModelId: "",
			openAiCustomModelInfo: existing,
		})

		fireEvent.click(screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }))
		const requestId = mockPostMessage.mock.calls.find(([msg]) => msg?.type === "probeOpenAiCompatibleServer")?.[0]
			.openAiServerProbeRequest.requestId

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "openAiCompatibleServerProbeResult",
						openAiServerProbeResult: {
							requestId,
							ok: true,
							detectedModelId: "gemma-3",
							contextWindow: 32768,
							supportsImages: true,
						},
					},
				}),
			)
		})

		expect(setField).toHaveBeenCalledWith("openAiModelId", "gemma-3")
		expect(setField).toHaveBeenCalledWith("openAiCustomModelInfo", {
			...existing,
			contextWindow: 32768,
			supportsImages: true,
		})
		expect(screen.getByText("settings:providers.customModel.detectFromServer.detected")).toBeInTheDocument()
	})

	it("does not overwrite a non-empty openAiModelId when detectedModelId is returned", () => {
		renderWith({
			openAiBaseUrl: "http://localhost:8080/v1",
			openAiModelId: "user-chosen-model",
		})

		fireEvent.click(screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }))
		const requestId = mockPostMessage.mock.calls.find(([msg]) => msg?.type === "probeOpenAiCompatibleServer")?.[0]
			.openAiServerProbeRequest.requestId

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "openAiCompatibleServerProbeResult",
						openAiServerProbeResult: {
							requestId,
							ok: true,
							detectedModelId: "server-model",
						},
					},
				}),
			)
		})

		expect(setField).not.toHaveBeenCalled()
		expect(screen.getByText("settings:providers.customModel.detectFromServer.noMetadata")).toBeInTheDocument()
	})

	it("sends the latest unsaved custom headers when Detect from server is clicked before debounce flushes", () => {
		vi.useFakeTimers()
		try {
			renderWith({
				openAiBaseUrl: "http://localhost:8080/v1",
				openAiHeaders: { "X-Team": "old" },
			})

			fireEvent.change(screen.getByDisplayValue("old"), { target: { value: "live-unsaved" } })
			fireEvent.click(
				screen.getByRole("button", { name: "settings:providers.customModel.detectFromServer.button" }),
			)

			const probeCalls = mockPostMessage.mock.calls.filter(([msg]) => msg?.type === "probeOpenAiCompatibleServer")
			expect(probeCalls).toHaveLength(1)
			expect(probeCalls[0][0].openAiServerProbeRequest.headers).toEqual({ "X-Team": "live-unsaved" })
		} finally {
			vi.useRealTimers()
		}
	})
})

describe("OpenAICompatible Component - custom headers profile isolation", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("does not write openAiHeaders on initial mount", () => {
		renderWith({
			openAiHeaders: { "X-Team": "alpha" },
		})

		act(() => {
			vi.advanceTimersByTime(500)
		})

		expect(setField).not.toHaveBeenCalled()
	})

	it("resets customHeaders and cancels pending debounce when switching profiles by id mid-edit", () => {
		const profileA: ProviderSettingsWithId = {
			id: "profile-a",
			openAiBaseUrl: "http://a.local/v1",
			openAiHeaders: { "X-Profile": "A" },
		}
		const profileB: ProviderSettingsWithId = {
			id: "profile-b",
			openAiBaseUrl: "http://b.local/v1",
			openAiHeaders: { "X-Profile": "B" },
		}

		const { rerender } = render(
			<OpenAICompatible
				apiConfiguration={profileA}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		const valueInput = screen.getByDisplayValue("A")
		fireEvent.change(valueInput, { target: { value: "A-edited" } })

		// Switch profiles before the 300ms debounce expires
		act(() => {
			vi.advanceTimersByTime(150)
		})
		rerender(
			<OpenAICompatible
				apiConfiguration={profileB}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		expect(screen.getByDisplayValue("X-Profile")).toBeInTheDocument()
		expect(screen.getByDisplayValue("B")).toBeInTheDocument()
		expect(screen.queryByDisplayValue("A-edited")).not.toBeInTheDocument()

		act(() => {
			vi.advanceTimersByTime(500)
		})

		expect(setField).not.toHaveBeenCalledWith("openAiHeaders", expect.anything(), expect.anything())
	})

	it("cancels pending debounce when switching profiles with different id and identical headers", () => {
		const profileA: ProviderSettingsWithId = {
			id: "profile-a",
			openAiHeaders: { "X-Shared": "same" },
		}
		const profileB: ProviderSettingsWithId = {
			id: "profile-b",
			openAiHeaders: { "X-Shared": "same" },
		}

		const { rerender } = render(
			<OpenAICompatible
				apiConfiguration={profileA}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		fireEvent.change(screen.getByDisplayValue("same"), { target: { value: "mutated" } })

		rerender(
			<OpenAICompatible
				apiConfiguration={profileB}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		expect(screen.getByDisplayValue("same")).toBeInTheDocument()

		act(() => {
			vi.advanceTimersByTime(500)
		})

		expect(setField).not.toHaveBeenCalled()
	})

	it("resets customHeaders and cancels pending debounce when external openAiHeaders change without id", () => {
		const { rerender } = render(
			<OpenAICompatible
				apiConfiguration={{ openAiHeaders: { "X-Old": "1" } }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		fireEvent.change(screen.getByDisplayValue("1"), { target: { value: "1-edited" } })

		rerender(
			<OpenAICompatible
				apiConfiguration={{ openAiHeaders: { "X-New": "2" } }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		expect(screen.getByDisplayValue("X-New")).toBeInTheDocument()
		expect(screen.getByDisplayValue("2")).toBeInTheDocument()
		expect(screen.queryByDisplayValue("X-Old")).not.toBeInTheDocument()

		act(() => {
			vi.advanceTimersByTime(500)
		})

		expect(setField).not.toHaveBeenCalled()
	})

	it("flushes user-edited headers after 300ms and preserves pending edits when openAiBaseUrl changes", () => {
		const { rerender } = render(
			<OpenAICompatible
				apiConfiguration={{ openAiBaseUrl: "http://localhost:8080/v1", openAiHeaders: { "X-A": "1" } }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		fireEvent.change(screen.getByDisplayValue("1"), { target: { value: "2" } })

		rerender(
			<OpenAICompatible
				apiConfiguration={{ openAiBaseUrl: "http://localhost:8081/v1", openAiHeaders: { "X-A": "1" } }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		act(() => {
			vi.advanceTimersByTime(300)
		})

		expect(setField).toHaveBeenCalledTimes(1)
		expect(setField).toHaveBeenCalledWith("openAiHeaders", { "X-A": "2" }, false)
	})

	it("keeps a newly added empty header row after the debounced flush re-renders unchanged headers", () => {
		const initialHeaders = { "X-A": "1" }
		const { rerender } = render(
			<OpenAICompatible
				apiConfiguration={{ openAiHeaders: initialHeaders }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		fireEvent.click(screen.getByRole("button", { name: "settings:common.add" }))
		expect(screen.getAllByPlaceholderText("settings:providers.headerName")).toHaveLength(2)

		act(() => {
			vi.advanceTimersByTime(300)
		})

		expect(setField).toHaveBeenCalledWith("openAiHeaders", { "X-A": "1" }, false)

		rerender(
			<OpenAICompatible
				apiConfiguration={{ openAiHeaders: { "X-A": "1" } }}
				setApiConfigurationField={setField}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
		)

		expect(screen.getAllByPlaceholderText("settings:providers.headerName")).toHaveLength(2)
	})
})
