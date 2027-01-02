import { render, screen } from "@/utils/test-utils"

import { AutoApprovedRequestLimitWarning } from "../AutoApprovedRequestLimitWarning"

vi.mock("react-i18next", () => ({
	Trans: ({ i18nKey }: { i18nKey: string }) => <span>{i18nKey}</span>,
	initReactI18next: { type: "3rdParty", init: () => {} },
}))

vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: vi.fn() },
}))

describe("AutoApprovedRequestLimitWarning", () => {
	it("renders safely when message.text contains malformed JSON", () => {
		render(
			<AutoApprovedRequestLimitWarning
				message={{ ts: 1, type: "ask", ask: "auto_approval_max_req_reached", text: "{broken" }}
			/>,
		)

		expect(screen.getByText("ask.autoApprovedRequestLimitReached.title")).toBeInTheDocument()
		expect(screen.getByRole("button")).toBeInTheDocument()
	})
})
