// npx vitest src/components/settings/__tests__/WebToolsSettings.spec.tsx

import { screen, fireEvent } from "@/utils/test-utils"

import { renderWithSettingsDraft } from "./settingsDraftTestUtils"
import { WebToolsSettings } from "../WebToolsSettings"
import { LabeledCheckbox as RealLabeledCheckbox } from "@/components/ui/labeled-checkbox"
import { Input as RealInput } from "@/components/ui/input"

vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

// Only the barrel is mocked: the text fields and the checkbox are the real ones,
// the Radix Select becomes a native select.
vi.mock("@/components/ui", () => ({
	Input: (props: any) => <RealInput {...props} />,
	LabeledCheckbox: (props: any) => <RealLabeledCheckbox {...props} />,
	Slider: ({ "data-testid": dataTestId }: any) => <input type="range" data-testid={dataTestId} />,
	Select: ({ value, onValueChange, children, "data-testid": dataTestId }: any) => (
		<select data-testid={dataTestId} value={value} onChange={(e: any) => onValueChange(e.target.value)}>
			{children}
		</select>
	),
	SelectTrigger: ({ children }: any) => <>{children}</>,
	SelectValue: () => null,
	SelectContent: ({ children }: any) => <>{children}</>,
	SelectItem: ({ value, children }: any) => <option value={value}>{children}</option>,
}))

describe("WebToolsSettings", () => {
	it("shows the crawl4ai server fields only for the crawl4ai reader and writes them to the Save buffer", () => {
		const { setField } = renderWithSettingsDraft(<WebToolsSettings />, { webToolsEnabled: true })

		expect(screen.getByTestId("web-fetch-backend-select")).toHaveValue("direct")
		expect(screen.queryByTestId("web-crawl4ai-url-input")).not.toBeInTheDocument()
		expect(screen.queryByTestId("web-crawl4ai-token-input")).not.toBeInTheDocument()

		fireEvent.change(screen.getByTestId("web-fetch-backend-select"), { target: { value: "crawl4ai" } })
		expect(setField).toHaveBeenCalledWith("webFetchBackend", "crawl4ai")

		fireEvent.change(screen.getByTestId("web-crawl4ai-url-input"), {
			target: { value: "http://localhost:11235" },
		})
		expect(setField).toHaveBeenCalledWith("crawl4aiBaseUrl", "http://localhost:11235")

		const token = screen.getByTestId("web-crawl4ai-token-input")
		expect(token).toHaveAttribute("type", "password")
		fireEvent.change(token, { target: { value: "secret" } })
		expect(setField).toHaveBeenCalledWith("crawl4aiApiToken", "secret")

		fireEvent.change(screen.getByTestId("web-fetch-backend-select"), { target: { value: "direct" } })
		expect(screen.queryByTestId("web-crawl4ai-url-input")).not.toBeInTheDocument()
	})
})
