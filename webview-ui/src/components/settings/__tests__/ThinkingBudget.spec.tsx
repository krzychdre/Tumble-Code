// npx vitest src/components/settings/__tests__/ThinkingBudget.spec.tsx

import { render, screen, fireEvent } from "@/utils/test-utils"

import { type ModelInfo, anthropicModels, openRouterDefaultModelInfo } from "@tumble-code/types"

import { ThinkingBudget } from "../ThinkingBudget"

vi.mock("@/components/ui", () => ({
	Slider: ({ value, onValueChange, min, max, step }: any) => (
		<input
			type="range"
			data-testid="slider"
			min={min}
			max={max}
			step={step}
			value={value[0]}
			onChange={(e) => onValueChange([parseInt(e.target.value)])}
		/>
	),
	Select: ({ children, value, onValueChange }: any) => (
		<div data-testid="select" data-value={value}>
			<input data-testid="select-input" onChange={(e) => onValueChange(e.target.value)} />
			{children}
		</div>
	),
	SelectTrigger: ({ children }: any) => <button data-testid="select-trigger">{children}</button>,
	SelectValue: ({ placeholder }: any) => <span data-testid="select-value">{placeholder}</span>,
	SelectContent: ({ children }: any) => <div data-testid="select-content">{children}</div>,
	SelectItem: ({ children, value }: any) => (
		<div data-testid={`select-item-${value}`} data-value={value}>
			{children}
		</div>
	),
}))

vi.mock("@/hooks/models/useSelectedModel", () => ({
	useSelectedModel: (apiConfiguration: any) => {
		// Return the model ID based on apiConfiguration for testing
		// For Gemini tests, check if apiProvider is gemini and use apiModelId
		if (apiConfiguration?.apiProvider === "gemini") {
			return {
				id: apiConfiguration?.apiModelId || "gemini-2.0-flash-exp",
				provider: "gemini",
				info: undefined,
			}
		}
		return {
			id: apiConfiguration?.apiModelId || "claude-3-5-sonnet-20241022",
			provider: apiConfiguration?.apiProvider || "anthropic",
			info: undefined,
		}
	},
}))

describe("ThinkingBudget", () => {
	const mockModelInfo: ModelInfo = {
		supportsReasoningBudget: true,
		requiredReasoningBudget: true,
		maxTokens: 16384,
		contextWindow: 200000,
		supportsPromptCache: true,
		supportsImages: true,
	}

	const defaultProps = {
		apiConfiguration: {},
		setApiConfigurationField: vi.fn(),
		modelInfo: mockModelInfo,
	}

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("should render nothing when model doesn't support thinking", () => {
		const { container } = render(
			<ThinkingBudget
				{...defaultProps}
				modelInfo={{
					...mockModelInfo,
					maxTokens: 16384,
					contextWindow: 200000,
					supportsPromptCache: true,
					supportsImages: true,
					supportsReasoningBudget: false,
				}}
			/>,
		)

		expect(container.firstChild).toBeNull()
	})

	it("should render simple reasoning toggle when model has supportsReasoningBinary (binary reasoning)", () => {
		render(
			<ThinkingBudget
				{...defaultProps}
				modelInfo={{
					...mockModelInfo,
					supportsReasoningBinary: true,
					supportsReasoningBudget: false,
					supportsReasoningEffort: false,
				}}
			/>,
		)

		// Should show the reasoning checkbox (translation key)
		expect(screen.getByText("settings:providers.useReasoning")).toBeInTheDocument()

		// Should NOT show sliders or other complex reasoning controls
		expect(screen.queryByTestId("reasoning-budget")).not.toBeInTheDocument()
		expect(screen.queryByTestId("reasoning-effort")).not.toBeInTheDocument()
	})

	it("should render sliders when model supports thinking", () => {
		render(<ThinkingBudget {...defaultProps} />)

		expect(screen.getAllByTestId("slider")).toHaveLength(2)
	})

	it("starts the max output slider of a Claude budget model at the default the request sends", () => {
		render(
			<ThinkingBudget
				{...defaultProps}
				apiConfiguration={{ enableReasoningEffort: true }}
				modelInfo={anthropicModels["claude-opus-4-5-20251101"]}
			/>,
		)

		expect(screen.getByText("20000")).toBeInTheDocument()
	})

	it("shows the toggle instead of the budget sliders on Opus 4.6", () => {
		render(
			<ThinkingBudget
				{...defaultProps}
				apiConfiguration={{ enableReasoningEffort: true }}
				modelInfo={anthropicModels["claude-opus-4-6"]}
			/>,
		)

		expect(screen.getByText("settings:providers.useReasoning")).toBeInTheDocument()
		expect(screen.queryByTestId("slider")).not.toBeInTheDocument()
	})

	it("should update modelMaxThinkingTokens", () => {
		const setApiConfigurationField = vi.fn()

		render(
			<ThinkingBudget
				{...defaultProps}
				apiConfiguration={{ modelMaxThinkingTokens: 4096 }}
				setApiConfigurationField={setApiConfigurationField}
			/>,
		)

		const sliders = screen.getAllByTestId("slider")
		fireEvent.change(sliders[1], { target: { value: "5000" } })

		expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxThinkingTokens", 5000)
	})

	it("should cap thinking tokens at 80% of max tokens", () => {
		const setApiConfigurationField = vi.fn()

		render(
			<ThinkingBudget
				{...defaultProps}
				apiConfiguration={{ modelMaxTokens: 10000, modelMaxThinkingTokens: 9000 }}
				setApiConfigurationField={setApiConfigurationField}
			/>,
		)

		// Effect should trigger and cap the value
		expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxThinkingTokens", 8000, false) // 80% of 10000
	})

	it("should use default thinking tokens if not provided", () => {
		render(<ThinkingBudget {...defaultProps} apiConfiguration={{ modelMaxTokens: 10000 }} />)

		// Default is 80% of max tokens, capped at 8192
		const sliders = screen.getAllByTestId("slider")
		expect(sliders[1]).toHaveValue("8000") // 80% of 10000
	})

	it("should use min thinking tokens of 1024 for non-Gemini models", () => {
		render(<ThinkingBudget {...defaultProps} apiConfiguration={{ modelMaxTokens: 1000 }} />)

		const sliders = screen.getAllByTestId("slider")
		expect(sliders[1].getAttribute("min")).toBe("1024")
	})

	it("should use min thinking tokens of 128 for Gemini 2.5 Pro models", () => {
		render(
			<ThinkingBudget
				{...defaultProps}
				apiConfiguration={{
					modelMaxTokens: 10000,
					apiProvider: "gemini",
					apiModelId: "gemini-2.5-pro-002",
				}}
			/>,
		)

		const sliders = screen.getAllByTestId("slider")
		expect(sliders[1].getAttribute("min")).toBe("128")
	})

	it("should use step of 128 for Gemini 2.5 Pro models", () => {
		render(
			<ThinkingBudget
				{...defaultProps}
				apiConfiguration={{
					modelMaxTokens: 10000,
					apiProvider: "gemini",
					apiModelId: "gemini-2.5-pro-002",
				}}
			/>,
		)

		const sliders = screen.getAllByTestId("slider")
		expect(sliders[1].getAttribute("step")).toBe("128")
	})

	it("should use step of 1024 for non-Gemini models", () => {
		render(
			<ThinkingBudget
				{...defaultProps}
				apiConfiguration={{
					modelMaxTokens: 10000,
					apiProvider: "anthropic",
					apiModelId: "claude-3-5-sonnet-20241022",
				}}
			/>,
		)

		const sliders = screen.getAllByTestId("slider")
		expect(sliders[1].getAttribute("step")).toBe("1024")
	})

	it("should update max tokens when slider changes", () => {
		const setApiConfigurationField = vi.fn()

		render(
			<ThinkingBudget
				{...defaultProps}
				apiConfiguration={{ modelMaxTokens: 10000 }}
				setApiConfigurationField={setApiConfigurationField}
			/>,
		)

		const sliders = screen.getAllByTestId("slider")
		fireEvent.change(sliders[0], { target: { value: "12000" } })

		expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxTokens", 12000)
	})

	describe("reasoning effort dropdown", () => {
		const reasoningEffortModelInfo: ModelInfo = {
			supportsReasoningEffort: true,
			contextWindow: 200000,
			supportsPromptCache: true,
		}

		it("should show 'disable' option when supportsReasoningEffort is boolean true", () => {
			render(<ThinkingBudget {...defaultProps} modelInfo={reasoningEffortModelInfo} />)

			expect(screen.getByTestId("reasoning-effort")).toBeInTheDocument()
			// "disable" should be shown when supportsReasoningEffort is true (boolean)
			expect(screen.getByTestId("select-item-disable")).toBeInTheDocument()
			expect(screen.getByTestId("select-item-low")).toBeInTheDocument()
			expect(screen.getByTestId("select-item-medium")).toBeInTheDocument()
			expect(screen.getByTestId("select-item-high")).toBeInTheDocument()
		})

		it("should NOT show 'disable' option when supportsReasoningEffort is an explicit array without disable", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					modelInfo={{
						...reasoningEffortModelInfo,
						supportsReasoningEffort: ["low", "high"],
					}}
				/>,
			)

			expect(screen.getByTestId("reasoning-effort")).toBeInTheDocument()
			// "disable" should NOT be shown when model explicitly specifies only ["low", "high"]
			expect(screen.queryByTestId("select-item-disable")).not.toBeInTheDocument()
			expect(screen.getByTestId("select-item-low")).toBeInTheDocument()
			expect(screen.queryByTestId("select-item-medium")).not.toBeInTheDocument()
			expect(screen.getByTestId("select-item-high")).toBeInTheDocument()
		})

		it("should show 'disable' option when supportsReasoningEffort array explicitly includes disable", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					modelInfo={{
						...reasoningEffortModelInfo,
						supportsReasoningEffort: ["disable", "low", "high"],
					}}
				/>,
			)

			expect(screen.getByTestId("reasoning-effort")).toBeInTheDocument()
			// "disable" should be shown when model explicitly includes it in the array
			expect(screen.getByTestId("select-item-disable")).toBeInTheDocument()
			expect(screen.getByTestId("select-item-low")).toBeInTheDocument()
			expect(screen.queryByTestId("select-item-medium")).not.toBeInTheDocument()
			expect(screen.getByTestId("select-item-high")).toBeInTheDocument()
		})

		it("should show 'none' option when supportsReasoningEffort array includes none", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					modelInfo={{
						...reasoningEffortModelInfo,
						supportsReasoningEffort: ["none", "low", "medium", "high"],
					}}
				/>,
			)

			expect(screen.getByTestId("reasoning-effort")).toBeInTheDocument()
			// Only values from the explicit array should be shown
			expect(screen.queryByTestId("select-item-disable")).not.toBeInTheDocument()
			expect(screen.getByTestId("select-item-none")).toBeInTheDocument()
			expect(screen.getByTestId("select-item-low")).toBeInTheDocument()
			expect(screen.getByTestId("select-item-medium")).toBeInTheDocument()
			expect(screen.getByTestId("select-item-high")).toBeInTheDocument()
		})

		// A stored effort that the current model does not offer (for example "xhigh" left over
		// after switching models) must not reach the Select: Radix renders an empty trigger for
		// a value that matches no item.
		it("should show the model default when the stored effort is not offered by the model", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ reasoningEffort: "xhigh" }}
					modelInfo={{
						...reasoningEffortModelInfo,
						supportsReasoningEffort: ["low", "medium", "high"],
						requiredReasoningEffort: true,
						reasoningEffort: "medium",
					}}
				/>,
			)

			expect(screen.getByTestId("select")).toHaveAttribute("data-value", "medium")
		})

		it("should show 'disable' when a stale stored effort meets a model with boolean support", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ reasoningEffort: "max" }}
					modelInfo={reasoningEffortModelInfo}
				/>,
			)

			expect(screen.getByTestId("select")).toHaveAttribute("data-value", "disable")
		})

		it("should fall back to the first option when neither the stored value nor the default is offered", () => {
			// The default here is "disable", but the explicit array does not offer it.
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{}}
					modelInfo={{
						...reasoningEffortModelInfo,
						supportsReasoningEffort: ["low", "high"],
					}}
				/>,
			)

			expect(screen.getByTestId("select")).toHaveAttribute("data-value", "low")
		})

		it("should keep the stored value when the model declares an empty option list", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ reasoningEffort: "medium" }}
					modelInfo={{
						...reasoningEffortModelInfo,
						supportsReasoningEffort: [] as any,
					}}
				/>,
			)

			expect(screen.getByTestId("select")).toHaveAttribute("data-value", "medium")
		})

		// A model's declared default effort applies even when reasoning is optional (e.g. DeepSeek V4
		// declares "high" and offers "disable"). The UI used to show "None" for these models, and a
		// stale enableReasoningEffort=false from a previous model kept reasoning off.
		describe("model default and normalization", () => {
			const deepSeekLike: ModelInfo = {
				...reasoningEffortModelInfo,
				supportsReasoningEffort: ["disable", "low", "medium", "high", "xhigh"],
				reasoningEffort: "high",
			}

			it("should show and keep the declared default of an optional reasoning model", () => {
				const setApiConfigurationField = vi.fn()
				render(
					<ThinkingBudget
						{...defaultProps}
						apiConfiguration={{ enableReasoningEffort: false }}
						setApiConfigurationField={setApiConfigurationField}
						modelInfo={deepSeekLike}
					/>,
				)

				expect(screen.getByTestId("select")).toHaveAttribute("data-value", "high")
				expect(setApiConfigurationField).toHaveBeenCalledWith("reasoningEffort", "high", false)
				expect(setApiConfigurationField).toHaveBeenCalledWith("enableReasoningEffort", true, false)
			})

			it("should preserve an explicit 'disable' choice on an optional reasoning model", () => {
				const setApiConfigurationField = vi.fn()
				render(
					<ThinkingBudget
						{...defaultProps}
						apiConfiguration={{ reasoningEffort: "disable", enableReasoningEffort: false }}
						setApiConfigurationField={setApiConfigurationField}
						modelInfo={deepSeekLike}
					/>,
				)

				expect(screen.getByTestId("select")).toHaveAttribute("data-value", "disable")
				expect(setApiConfigurationField).not.toHaveBeenCalled()
			})

			it("should keep reasoning off by default when the model declares no default", () => {
				const setApiConfigurationField = vi.fn()
				render(
					<ThinkingBudget
						{...defaultProps}
						apiConfiguration={{}}
						setApiConfigurationField={setApiConfigurationField}
						modelInfo={reasoningEffortModelInfo}
					/>,
				)

				expect(screen.getByTestId("select")).toHaveAttribute("data-value", "disable")
				expect(setApiConfigurationField).not.toHaveBeenCalled()
			})

			it("should replace a stale stored effort with the shown value", () => {
				// The backend drops reasoning when the stored effort is not in the model's list,
				// so the shown value has to become the stored one.
				const setApiConfigurationField = vi.fn()
				render(
					<ThinkingBudget
						{...defaultProps}
						apiConfiguration={{ reasoningEffort: "max" }}
						setApiConfigurationField={setApiConfigurationField}
						modelInfo={{
							...reasoningEffortModelInfo,
							supportsReasoningEffort: ["low", "medium", "high"],
							requiredReasoningEffort: true,
							reasoningEffort: "medium",
						}}
					/>,
				)

				expect(setApiConfigurationField).toHaveBeenCalledWith("reasoningEffort", "medium", false)
			})

			it("should store the first offered effort when the model offers no 'disable' and no default", () => {
				const setApiConfigurationField = vi.fn()
				render(
					<ThinkingBudget
						{...defaultProps}
						apiConfiguration={{}}
						setApiConfigurationField={setApiConfigurationField}
						modelInfo={{ ...reasoningEffortModelInfo, supportsReasoningEffort: ["low", "high"] }}
					/>,
				)

				expect(setApiConfigurationField).toHaveBeenCalledWith("reasoningEffort", "low", false)
				expect(setApiConfigurationField).toHaveBeenCalledWith("enableReasoningEffort", true, false)
			})
		})

		it("should keep a stored 'xhigh' when the model offers it", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ reasoningEffort: "xhigh" }}
					modelInfo={{
						...reasoningEffortModelInfo,
						supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh"],
					}}
				/>,
			)

			expect(screen.getByTestId("select")).toHaveAttribute("data-value", "xhigh")
			expect(screen.getByTestId("select-item-xhigh")).toBeInTheDocument()
			expect(screen.queryByTestId("select-item-max")).not.toBeInTheDocument()
		})
	})

	describe("Claude effort select (thinking toggle plus output_config.effort)", () => {
		it.each([
			["binary thinking toggle", "claude-haiku-5-5", "medium"],
			["budget thinking toggle", "claude-opus-4-5-20251101", "high"],
		] as const)("shows the select next to the %s, even with thinking off", (_name, id, modelDefault) => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ apiModelId: id, enableReasoningEffort: false }}
					modelInfo={anthropicModels[id]}
				/>,
			)

			expect(screen.getByText("settings:providers.useReasoning")).toBeInTheDocument()
			expect(screen.getByTestId("anthropic-reasoning-effort")).toBeInTheDocument()
			// Unset shows the model default, which the API applies when the field is omitted.
			expect(screen.getByTestId("select")).toHaveAttribute("data-value", modelDefault)
			expect(screen.queryByTestId("reasoning-effort")).not.toBeInTheDocument()
		})

		// An unset toggle sends no `thinking`, which runs the model's default: on for Claude 5, off for Opus 4.8.
		it.each([
			["claude-sonnet-5", undefined, true],
			["claude-sonnet-5", false, false],
			["claude-opus-4-8", undefined, false],
		] as const)("shows %s with the toggle %s as checked: %s", (id, enableReasoningEffort, checked) => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ apiModelId: id, enableReasoningEffort }}
					modelInfo={anthropicModels[id]}
				/>,
			)

			expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(checked)
		})

		// The catalog's thinkingOff "unavailable": a toggle there would change nothing.
		it.each(["claude-opus-5-5", "claude-fable-5-2", "claude-mythos-5-2"] as const)(
			"shows only the effort select where thinking cannot be turned off (%s)",
			(id) => {
				render(
					<ThinkingBudget
						{...defaultProps}
						apiConfiguration={{ apiModelId: id, enableReasoningEffort: false }}
						modelInfo={anthropicModels[id]}
					/>,
				)

				expect(screen.queryByText("settings:providers.useReasoning")).not.toBeInTheDocument()
				expect(screen.getByTestId("anthropic-reasoning-effort")).toBeInTheDocument()
			},
		)

		it("offers exactly the model's levels", () => {
			render(<ThinkingBudget {...defaultProps} modelInfo={anthropicModels["claude-opus-4-6"]} />)

			expect(screen.getByTestId("select-item-max")).toBeInTheDocument()
			expect(screen.queryByTestId("select-item-xhigh")).not.toBeInTheDocument()
			expect(screen.queryByTestId("select-item-disable")).not.toBeInTheDocument()
			expect(screen.queryByTestId("select-item-minimal")).not.toBeInTheDocument()
		})

		it("shows the stored level when the model offers it", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ reasoningEffort: "xhigh" }}
					modelInfo={anthropicModels["claude-opus-5-5"]}
				/>,
			)

			expect(screen.getByTestId("select")).toHaveAttribute("data-value", "xhigh")
		})

		it("shows the default for a carried-over level the model does not offer, without writing anything", () => {
			const setApiConfigurationField = vi.fn()
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ reasoningEffort: "xhigh" }}
					setApiConfigurationField={setApiConfigurationField}
					modelInfo={anthropicModels["claude-sonnet-4-6"]}
				/>,
			)

			expect(screen.getByTestId("select")).toHaveAttribute("data-value", "high")
			expect(setApiConfigurationField).not.toHaveBeenCalled()
		})

		it("never turns thinking on by itself", () => {
			const setApiConfigurationField = vi.fn()
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ enableReasoningEffort: false }}
					setApiConfigurationField={setApiConfigurationField}
					modelInfo={anthropicModels["claude-opus-4-8"]}
				/>,
			)

			expect(setApiConfigurationField).not.toHaveBeenCalled()
		})

		it("stores only the chosen level, leaving the thinking toggle alone", () => {
			const setApiConfigurationField = vi.fn()
			render(
				<ThinkingBudget
					{...defaultProps}
					setApiConfigurationField={setApiConfigurationField}
					modelInfo={anthropicModels["claude-fable-5-1"]}
				/>,
			)

			fireEvent.change(screen.getByTestId("select-input"), { target: { value: "max" } })

			expect(setApiConfigurationField).toHaveBeenCalledTimes(1)
			expect(setApiConfigurationField).toHaveBeenCalledWith("reasoningEffort", "max")
		})

		it("marks the model default in the option labels", () => {
			render(<ThinkingBudget {...defaultProps} modelInfo={anthropicModels["claude-opus-5-5"]} />)

			expect(screen.getByTestId("select-item-medium")).toHaveTextContent(
				"settings:providers.reasoningEffort.modelDefault",
			)
			expect(screen.getByTestId("select-item-high")).toHaveTextContent("settings:providers.reasoningEffort.high")
		})

		// OpenRouter sends the Claude effort only inside `reasoning`, so it has no effect with thinking off.
		it.each([
			[false, false],
			[true, true],
		])("OpenRouter Claude with thinking %s shows the select: %s", (thinkingOn, shown) => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ enableReasoningEffort: thinkingOn }}
					modelInfo={openRouterDefaultModelInfo}
				/>,
			)

			expect(screen.getByText("settings:providers.useReasoning")).toBeInTheDocument()
			expect(!!screen.queryByTestId("anthropic-reasoning-effort")).toBe(shown)
		})

		it("shows no effort select for a Claude model without effort levels", () => {
			render(<ThinkingBudget {...defaultProps} modelInfo={anthropicModels["claude-haiku-4-5-20251001"]} />)

			expect(screen.queryByTestId("anthropic-reasoning-effort")).not.toBeInTheDocument()
		})
	})

	describe("configurable max output tokens (supportsMaxTokens)", () => {
		// Mirrors Z.ai GLM-5.2: max output budget plus a reasoning-effort dropdown,
		// but no reasoning-budget control.
		const glmModelInfo: ModelInfo = {
			supportsMaxTokens: true,
			supportsReasoningEffort: ["disable", "high", "max"],
			maxTokens: 131072,
			contextWindow: 200000,
			supportsPromptCache: true,
		}

		const glmApiConfiguration = { apiProvider: "zai", apiModelId: "glm-5.2" } as const

		it("should render the max output tokens slider alongside the reasoning effort dropdown", () => {
			render(<ThinkingBudget {...defaultProps} apiConfiguration={glmApiConfiguration} modelInfo={glmModelInfo} />)

			expect(screen.getByTestId("max-output-tokens")).toBeInTheDocument()
			expect(screen.getByTestId("reasoning-effort")).toBeInTheDocument()
		})

		it("should default the slider to the 20%-of-context clamp when modelMaxTokens is unset", () => {
			render(<ThinkingBudget {...defaultProps} apiConfiguration={glmApiConfiguration} modelInfo={glmModelInfo} />)

			// Z.ai GLM models are clamped to 20% of the context window by default
			// (200000 * 0.2 = 40000); the user can raise it via an explicit modelMaxTokens override.
			const slider = screen.getByTestId("max-output-tokens").querySelector("input[type='range']")!
			expect(slider).toHaveValue("40000")
		})

		it("should reflect an explicit modelMaxTokens override on the slider", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={{ ...glmApiConfiguration, modelMaxTokens: 100000 }}
					modelInfo={glmModelInfo}
				/>,
			)

			const slider = screen.getByTestId("max-output-tokens").querySelector("input[type='range']")!
			expect(slider).toHaveValue("100000")
		})

		it("should NOT persist modelMaxTokens on initial render (no user action)", () => {
			const setApiConfigurationField = vi.fn()
			render(
				<ThinkingBudget
					{...defaultProps}
					setApiConfigurationField={setApiConfigurationField}
					apiConfiguration={glmApiConfiguration}
					modelInfo={glmModelInfo}
				/>,
			)

			// Initialization must not write the default clamp back to settings.
			expect(setApiConfigurationField).not.toHaveBeenCalledWith("modelMaxTokens", expect.anything())
			expect(setApiConfigurationField).not.toHaveBeenCalledWith(
				"modelMaxTokens",
				expect.anything(),
				expect.anything(),
			)
		})

		it("should persist modelMaxTokens as a user action when the slider changes", () => {
			const setApiConfigurationField = vi.fn()
			render(
				<ThinkingBudget
					{...defaultProps}
					setApiConfigurationField={setApiConfigurationField}
					apiConfiguration={glmApiConfiguration}
					modelInfo={glmModelInfo}
				/>,
			)

			const slider = screen.getByTestId("max-output-tokens").querySelector("input[type='range']")!
			fireEvent.change(slider, { target: { value: "65536" } })

			// A real user edit persists modelMaxTokens without the isUserAction=false flag.
			expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxTokens", 65536)
		})

		it("should not render the standalone slider when supportsMaxTokens is absent", () => {
			render(
				<ThinkingBudget
					{...defaultProps}
					apiConfiguration={glmApiConfiguration}
					modelInfo={{
						supportsReasoningEffort: ["disable", "high", "max"],
						maxTokens: 131072,
						contextWindow: 200000,
						supportsPromptCache: true,
					}}
				/>,
			)

			expect(screen.queryByTestId("max-output-tokens")).not.toBeInTheDocument()
			expect(screen.getByTestId("reasoning-effort")).toBeInTheDocument()
		})
	})
})
