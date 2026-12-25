import { act, fireEvent, render, screen } from "@/utils/test-utils"
import { vscode } from "@src/utils/vscode"

import { CloudView } from "../CloudView"

// Mock the translation context
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => {
			const translations: Record<string, string> = {
				"cloud:title": "Cloud",
				"settings:common.done": "Done",
				"cloud:signIn": "Connect to Roo Code Cloud",
				"cloud:cloudBenefitsTitle": "Try Roo Code Cloud",
				"cloud:cloudBenefitWalkaway": "Follow and control tasks from anywhere (including your phone)",
				"cloud:cloudBenefitHistory": "Access your task history from anywhere and share them with others",
				"cloud:cloudBenefitMetrics": "Get a holistic view of your token consumption",
				"cloud:logOut": "Log out",
				"cloud:connect": "Get started",
				"cloud:visitCloudWebsite": "Visit Roo Code Cloud",
				"cloud:taskSync": "Task sync",
				"cloud:taskSyncDescription": "Sync your tasks for viewing and sharing on Roo Code Cloud",
				"cloud:taskSyncManagedByOrganization": "Task sync is managed by your organization",
				"cloud:usageMetricsAlwaysReported": "Model usage info is always reported when logged in",
				"cloud:profilePicture": "Profile picture",
				"cloud:cloudUrlPillLabel": "Roo Code Cloud URL: ",
			}
			return translations[key] || key
		},
	}),
}))

// Mock vscode utilities
vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

// Mock the extension state context
const mockExtensionState = {
	taskSyncEnabled: true,
	setTaskSyncEnabled: vi.fn(),
}

vi.mock("@src/context/ExtensionStateContext", () => ({
	useExtensionSelector: (selector: (s: never) => unknown) => selector(mockExtensionState as never),

	useExtensionState: () => mockExtensionState,
}))

// Mock window global for images
Object.defineProperty(window, "IMAGES_BASE_URI", {
	value: "/images",
	writable: true,
})

describe("CloudView", () => {
	it("should display benefits when user is not authenticated", () => {
		render(<CloudView userInfo={null} isAuthenticated={false} cloudApiUrl="https://app.tumblecode.dev" />)

		// Check that the benefits section is displayed
		expect(screen.getByRole("heading", { name: "Try Roo Code Cloud" })).toBeInTheDocument()
		// Self-hosting already works, so the old "coming soon" line is gone.
		expect(screen.queryByText(/coming soon|cloudComingSoon/i)).not.toBeInTheDocument()
		expect(screen.getByText("Follow and control tasks from anywhere (including your phone)")).toBeInTheDocument()
		expect(
			screen.getByText("Access your task history from anywhere and share them with others"),
		).toBeInTheDocument()
		expect(screen.getByText("Get a holistic view of your token consumption")).toBeInTheDocument()

		// Check that the connect button is also present
		expect(screen.getByRole("button", { name: "Get started" })).toBeInTheDocument()
	})

	it("should not display benefits when user is authenticated", () => {
		const mockUserInfo = {
			name: "Test User",
			email: "test@example.com",
		}

		render(<CloudView userInfo={mockUserInfo} isAuthenticated={true} cloudApiUrl="https://app.tumblecode.dev" />)

		// Check that the benefits section is NOT displayed
		expect(screen.queryByText("Access free and paid models that work great with Roo")).not.toBeInTheDocument()
		expect(screen.queryByText("Give tasks to autonomous Cloud agents")).not.toBeInTheDocument()
		expect(
			screen.queryByText("Get code reviews on GitHub, start tasks from Slack and more"),
		).not.toBeInTheDocument()
		expect(
			screen.queryByText("Follow and control tasks from anywhere (including your phone)"),
		).not.toBeInTheDocument()
		expect(
			screen.queryByText("Access your task history from anywhere and share them with others"),
		).not.toBeInTheDocument()
		expect(screen.queryByText("Get a holistic view of your token consumption")).not.toBeInTheDocument()

		// Check that user info is displayed instead
		expect(screen.getByText("Test User")).toBeInTheDocument()
		expect(screen.getByText("test@example.com")).toBeInTheDocument()
	})

	it("should not display cloud URL pill when pointing to production", () => {
		const mockUserInfo = {
			name: "Test User",
			email: "test@example.com",
		}

		render(<CloudView userInfo={mockUserInfo} isAuthenticated={true} cloudApiUrl="https://app.tumblecode.dev" />)

		// Check that the cloud URL pill is NOT displayed for production URL
		expect(screen.queryByText(/Roo Code Cloud URL:/)).not.toBeInTheDocument()
	})

	it("should display cloud URL pill when pointing to non-production environment", () => {
		const mockUserInfo = {
			name: "Test User",
			email: "test@example.com",
		}

		render(
			<CloudView userInfo={mockUserInfo} isAuthenticated={true} cloudApiUrl="https://staging.tumblecode.dev" />,
		)

		// Check that the cloud URL pill is displayed with the staging URL
		expect(screen.getByText(/Roo Code Cloud URL:/)).toBeInTheDocument()
		expect(screen.getByText("https://staging.tumblecode.dev")).toBeInTheDocument()
	})

	it("should display cloud URL pill for non-authenticated users when not pointing to production", () => {
		render(<CloudView userInfo={null} isAuthenticated={false} cloudApiUrl="https://dev.tumblecode.dev" />)

		// Check that the cloud URL pill is displayed even when not authenticated
		expect(screen.getByText(/Roo Code Cloud URL:/)).toBeInTheDocument()
		expect(screen.getByText("https://dev.tumblecode.dev")).toBeInTheDocument()
	})

	it("should not display cloud URL pill when cloudApiUrl is undefined", () => {
		const mockUserInfo = {
			name: "Test User",
			email: "test@example.com",
		}

		render(<CloudView userInfo={mockUserInfo} isAuthenticated={true} />)

		// Check that the cloud URL pill is NOT displayed when cloudApiUrl is undefined
		expect(screen.queryByText(/Roo Code Cloud URL:/)).not.toBeInTheDocument()
	})

	it("should disable task sync toggle for organization users", () => {
		const mockUserInfo = {
			name: "Test User",
			email: "test@example.com",
			organizationId: "org-123",
			organizationName: "Test Organization",
		}

		render(<CloudView userInfo={mockUserInfo} isAuthenticated={true} cloudApiUrl="https://app.tumblecode.dev" />)

		// Check that the task sync toggle is disabled for organization users
		const taskSyncToggle = screen.getByTestId("task-sync-toggle")
		expect(taskSyncToggle).toBeInTheDocument()
		expect(taskSyncToggle).toHaveAttribute("tabindex", "-1")

		// Check that the lock icon is displayed (indicating organization control)
		const lockIcon = screen.getByTestId("task-sync-toggle").parentElement?.querySelector(".lucide-lock")
		expect(lockIcon).toBeInTheDocument()

		// Check that the tooltip trigger is present (which contains the organization message)
		const tooltipTrigger = screen
			.getByTestId("task-sync-toggle")
			.parentElement?.querySelector('[data-slot="tooltip-trigger"]')
		expect(tooltipTrigger).toBeInTheDocument()
	})

	it("should enable task sync toggle for non-organization users", () => {
		const mockUserInfo = {
			name: "Test User",
			email: "test@example.com",
			// No organizationId - regular user
		}

		render(<CloudView userInfo={mockUserInfo} isAuthenticated={true} cloudApiUrl="https://app.tumblecode.dev" />)

		// Check that the task sync toggle is enabled for non-organization users
		const taskSyncToggle = screen.getByTestId("task-sync-toggle")
		expect(taskSyncToggle).toBeInTheDocument()
		expect(taskSyncToggle).toHaveAttribute("tabindex", "0")

		// Check that the organization message is NOT displayed
		expect(screen.queryByText("Task sync is managed by your organization")).not.toBeInTheDocument()
	})

	it("should show task sync state correctly for organization users", () => {
		const mockUserInfo = {
			name: "Test User",
			email: "test@example.com",
			organizationId: "org-123",
			organizationName: "Test Organization",
		}

		// Test with task sync enabled
		render(<CloudView userInfo={mockUserInfo} isAuthenticated={true} cloudApiUrl="https://app.tumblecode.dev" />)

		// Check that the toggle shows the current state (enabled in this case)
		const taskSyncToggle = screen.getByTestId("task-sync-toggle")
		expect(taskSyncToggle).toHaveAttribute("aria-checked", "true")
		expect(taskSyncToggle).toHaveAttribute("tabindex", "-1")
	})

	it("the manual callback URL is sent at once when pasted, and only on Enter when typed", () => {
		vi.useFakeTimers()
		try {
			const postMessage = vi.mocked(vscode.postMessage)
			render(<CloudView userInfo={null} isAuthenticated={false} cloudApiUrl="https://app.tumblecode.dev" />)
			fireEvent.click(screen.getByRole("button", { name: "Get started" }))
			fireEvent.click(screen.getByText("cloud:havingTrouble"))
			postMessage.mockClear()

			const url = "vscode://QUB-IT.tumble-code/auth/clerk/callback?state=s&code=c"
			const input = screen.getByPlaceholderText(/auth\/clerk\/callback/) as HTMLInputElement
			const sent = () => postMessage.mock.calls.filter(([m]) => (m as any).type === "rooCloudManualUrl")

			// Typed by hand: a complete-looking URL is not sent until Enter.
			fireEvent.input(input, { target: { value: url }, inputType: "insertText" })
			act(() => vi.advanceTimersByTime(200))
			expect(sent()).toEqual([])
			fireEvent.keyDown(input, { key: "Enter" })
			expect(sent()).toEqual([[{ type: "rooCloudManualUrl", text: url }]])

			// Pasted: sent without Enter.
			postMessage.mockClear()
			fireEvent.input(input, { target: { value: "" } })
			fireEvent.input(input, { target: { value: url }, inputType: "insertFromPaste" })
			act(() => vi.advanceTimersByTime(200))
			expect(sent()).toEqual([[{ type: "rooCloudManualUrl", text: url }]])
		} finally {
			vi.useRealTimers()
		}
	})
	it("a completed sign-in ends the sign-in progress and the manual URL entry", () => {
		const view = (isAuthenticated: boolean) => (
			<CloudView userInfo={null} isAuthenticated={isAuthenticated} cloudApiUrl="https://app.tumblecode.dev" />
		)
		const { rerender } = render(view(false))
		fireEvent.click(screen.getByRole("button", { name: "Get started" }))
		fireEvent.click(screen.getByText("cloud:havingTrouble"))
		expect(screen.getByPlaceholderText(/auth\/clerk\/callback/)).toBeInTheDocument()

		rerender(view(true))
		rerender(view(false))

		expect(screen.queryByPlaceholderText(/auth\/clerk\/callback/)).not.toBeInTheDocument()
		expect(screen.queryByText("cloud:havingTrouble")).not.toBeInTheDocument()
	})

	it("stops the spinner and shows an inline error when cloudAuthResult reports failure", () => {
		render(<CloudView userInfo={null} isAuthenticated={false} cloudApiUrl="https://app.tumblecode.dev" />)
		fireEvent.click(screen.getByRole("button", { name: "Get started" }))
		expect(screen.getByText("cloud:authWaiting")).toBeInTheDocument()

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "cloudAuthResult", text: "rooCloudSignIn", success: false, error: "Sign-in failed" },
				}),
			)
		})

		expect(screen.queryByText("cloud:authWaiting")).not.toBeInTheDocument()
		expect(screen.getByTestId("cloud-auth-error")).toHaveTextContent("Sign-in failed")
		expect(screen.getByRole("button", { name: "cloud:retry" })).toBeInTheDocument()
	})

	it("validates manual callback URLs when Connect is clicked", () => {
		const postMessage = vi.mocked(vscode.postMessage)
		postMessage.mockClear()
		render(<CloudView userInfo={null} isAuthenticated={false} cloudApiUrl="https://app.tumblecode.dev" />)
		fireEvent.click(screen.getByRole("button", { name: "Get started" }))
		fireEvent.click(screen.getByText("cloud:havingTrouble"))

		const input = screen.getByPlaceholderText(/auth\/clerk\/callback/)
		fireEvent.input(input, { target: { value: "https://invalid.example.com" } })
		fireEvent.click(screen.getByRole("button", { name: "cloud:manualConnect" }))

		expect(screen.getByText("cloud:invalidCallbackUrl")).toBeInTheDocument()
		expect(postMessage.mock.calls.filter(([m]) => (m as any).type === "rooCloudManualUrl")).toEqual([])
	})

	it("renders a neutral server icon (not a warning triangle) for self-hosted URLs", () => {
		const { container } = render(
			<CloudView userInfo={{ name: "A", email: "a@b.c" }} isAuthenticated={true} cloudApiUrl="https://self.example.com" />,
		)

		expect(container.querySelector(".lucide-triangle-alert")).not.toBeInTheDocument()
		expect(container.querySelector(".lucide-server")).toBeInTheDocument()
	})
})
