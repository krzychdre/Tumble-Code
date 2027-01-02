import { act, render, screen } from "@/utils/test-utils"
import { openAiCodexModels } from "@tumble-code/types"

import { OpenAICodex } from "../OpenAICodex"

const { postMessage } = vi.hoisted(() => ({ postMessage: vi.fn() }))

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage } }))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

// The picker's own behaviour is tested with it; here only the models it is given count.
vi.mock("../../ModelPicker", () => ({
	ModelPicker: ({ models }: { models: Record<string, unknown> }) => (
		<ul aria-label="models">
			{Object.keys(models).map((id) => (
				<li key={id}>{id}</li>
			))}
		</ul>
	),
}))

const shownModels = () => screen.getAllByRole("listitem").map((item) => item.textContent)

const answer = (data: Record<string, unknown>) =>
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "openAiCodexModels", ...data } }))
	})

const renderForm = (openAiCodexIsAuthenticated: boolean) =>
	render(
		<OpenAICodex
			apiConfiguration={{ apiModelId: "gpt-6.2-sol" }}
			setApiConfigurationField={vi.fn()}
			openAiCodexIsAuthenticated={openAiCodexIsAuthenticated}
		/>,
	)

describe("OpenAICodex settings", () => {
	beforeEach(() => postMessage.mockClear())

	it("signed out: offers Continue with ChatGPT, asks for no account models and shows the whole table", () => {
		renderForm(false)

		expect(screen.getByText("settings:providers.openAiCodex.signInButton")).toBeInTheDocument()
		expect(screen.getByText("settings:providers.openAiCodex.planDescription")).toBeInTheDocument()
		expect(postMessage).not.toHaveBeenCalled()
		expect(shownModels()).toEqual(Object.keys(openAiCodexModels))
	})

	it("signed in: shows the plan in use with a Manage usage link and only the account's models", () => {
		renderForm(true)

		expect(postMessage).toHaveBeenCalledWith({ type: "requestOpenAiCodexModels" })
		expect(screen.getByText("settings:providers.openAiCodex.manageUsage")).toHaveAttribute(
			"href",
			"https://chatgpt.com/settings/usage",
		)

		answer({ values: { modelIds: ["gpt-6.3-astra", "gpt-6.2-sol", "not-in-our-table"] } })

		expect(shownModels()).toEqual(["gpt-6.2-sol", "gpt-6.3-astra"])
	})

	it("signed in: keeps the whole table when the account's models cannot be listed", () => {
		renderForm(true)

		answer({ error: "Listing the ChatGPT plan models failed: 503" })

		expect(shownModels()).toEqual(Object.keys(openAiCodexModels))
	})

	it("signed in: keeps the whole table when the account returns an empty model list", () => {
		renderForm(true)

		answer({ values: { modelIds: [] } })

		expect(shownModels()).toEqual(Object.keys(openAiCodexModels))
	})
})
