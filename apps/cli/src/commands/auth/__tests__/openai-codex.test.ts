import {
	getOpenAiCodexAuthStatus,
	loginToOpenAiCodex,
	logoutFromOpenAiCodex,
	type OpenAiCodexOAuthManager,
} from "../openai-codex.js"

function createManager(overrides: Partial<OpenAiCodexOAuthManager> = {}) {
	const credentials = { email: "plus@example.com" }
	const manager: OpenAiCodexOAuthManager = {
		startAuthorizationFlow: vi.fn(async () => "https://auth.openai.test/authorize"),
		waitForCallback: vi.fn(async () => credentials),
		cancelAuthorizationFlow: vi.fn(),
		signOut: vi.fn(async () => ({ revoked: true })),
		isAuthenticated: vi.fn(async () => true),
		getEmail: vi.fn(async () => credentials.email ?? null),
		...overrides,
	}
	return { manager, credentials }
}

describe("OpenAI Codex CLI authentication", () => {
	beforeEach(() => {
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterEach(() => vi.restoreAllMocks())

	it("opens the PKCE URL, waits for callback, and cleans up", async () => {
		const { manager, credentials } = createManager()
		const opener = vi.fn(async () => true)
		const result = await loginToOpenAiCodex({ createManager: async () => manager, openExternal: opener })

		expect(result).toEqual({ success: true, email: credentials.email })
		expect(opener).toHaveBeenCalledWith("https://auth.openai.test/authorize")
		expect(manager.waitForCallback).toHaveBeenCalledOnce()
		expect(manager.cancelAuthorizationFlow).toHaveBeenCalledOnce()
	})

	it("prints a manual fallback while still accepting the callback", async () => {
		const { manager } = createManager()
		const result = await loginToOpenAiCodex({ createManager: async () => manager, openExternal: async () => false })

		expect(result.success).toBe(true)
		expect(console.log).toHaveBeenCalledWith("Please open the URL above in your browser manually.")
	})

	it("returns a failure and cancels the listener when callback processing fails", async () => {
		const { manager } = createManager({
			waitForCallback: vi.fn(async () => Promise.reject(new Error("state mismatch"))),
		})
		const result = await loginToOpenAiCodex({ createManager: async () => manager, openExternal: async () => true })

		expect(result).toEqual({ success: false, error: "state mismatch" })
		expect(manager.cancelAuthorizationFlow).toHaveBeenCalledOnce()
	})

	it("reports authenticated status with the account email", async () => {
		const { manager } = createManager()
		await expect(getOpenAiCodexAuthStatus({ createManager: async () => manager })).resolves.toEqual({
			authenticated: true,
			email: "plus@example.com",
		})
	})

	it("reports unauthenticated status", async () => {
		const { manager } = createManager({ isAuthenticated: vi.fn(async () => false) })
		await expect(getOpenAiCodexAuthStatus({ createManager: async () => manager })).resolves.toEqual({
			authenticated: false,
		})
	})

	it.each([
		[true, false],
		[false, true],
	])("signs out (revoked %s) and warns only when the revocation is unconfirmed", async (revoked, warns) => {
		const { manager } = createManager({ signOut: vi.fn(async () => ({ revoked })) })
		await expect(logoutFromOpenAiCodex({ createManager: async () => manager })).resolves.toEqual({ success: true })
		expect(manager.signOut).toHaveBeenCalledOnce()
		const warned = vi
			.mocked(console.log)
			.mock.calls.some(([line]) => String(line).includes("did not confirm that the session was revoked"))
		expect(warned).toBe(warns)
	})
})
