import { logger } from "../../../utils/logging"
import { CLIENT_ID, HOST_ID, KEY, json, makeManager, sentForm, signedIn, text } from "./oauth-fixtures"

const expired = () => signedIn({ expires: Date.now() - 1000 })
const refreshed = (access: string) =>
	json({ access_token: access, refresh_token: `${access}-refresh`, expires_in: 3600 })
const { tokens: _none, ...signedOut } = signedIn()

describe("ChatGPT sign-in session", () => {
	let fetchMock: ReturnType<typeof vi.fn>

	beforeEach(() => {
		fetchMock = vi.fn()
		vi.stubGlobal("fetch", fetchMock)
		vi.spyOn(logger, "info").mockImplementation(() => {})
		vi.spyOn(logger, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.unstubAllGlobals()
		vi.restoreAllMocks()
	})

	describe("refresh", () => {
		it("returns a valid token without a request", async () => {
			const { manager } = makeManager(signedIn())
			expect(await manager.getAccessToken()).toBe("old-access")
			expect(fetchMock).not.toHaveBeenCalled()
		})

		it("refreshes an expired token once for concurrent callers with the issued client id and the resource", async () => {
			fetchMock.mockResolvedValue(refreshed("new"))
			const { manager, stored } = makeManager(expired())

			expect(await Promise.all([manager.getAccessToken(), manager.getAccessToken()])).toEqual(["new", "new"])

			expect(fetchMock).toHaveBeenCalledTimes(1)
			expect(sentForm(fetchMock)).toEqual({
				url: "https://auth.openai.com/api/accounts/oauth/token",
				form: {
					grant_type: "refresh_token",
					client_id: CLIENT_ID,
					refresh_token: "old-refresh",
					resource: "https://api.openai.com/v1",
				},
			})
			expect(stored()).toEqual({
				...signedOut,
				tokens: { access_token: "new", refresh_token: "new-refresh", expires: expect.any(Number) },
			})
		})

		it("forceRefreshAccessToken refreshes a token that has not expired", async () => {
			fetchMock.mockResolvedValue(refreshed("forced"))
			const { manager } = makeManager(signedIn())

			expect(await manager.forceRefreshAccessToken()).toBe("forced")
		})

		it.each([
			"invalid_grant",
			"invalid_refresh_token",
			"token_expired",
			"refresh_token_expired",
			"refresh_token_invalidated",
			"refresh_token_reused",
		])("an unusable refresh token (%s) drops the tokens and keeps the registration", async (code) => {
			fetchMock.mockResolvedValue(json({ error: code }, 400))
			const { manager, stored } = makeManager(expired())

			expect(await manager.getAccessToken()).toBeNull()
			expect(stored()).toEqual(signedOut)
			expect(await manager.getAuthenticationStatus()).toBe(false)
		})

		it("reads the code from an error object too", async () => {
			fetchMock.mockResolvedValue(json({ error: { code: "refresh_token_reused", message: "reused" } }, 401))
			const { manager, stored } = makeManager(expired())

			expect(await manager.getAccessToken()).toBeNull()
			expect(stored()!.tokens).toBeUndefined()
		})

		it("a server or network error keeps the tokens, and the next call retries", async () => {
			fetchMock
				.mockResolvedValueOnce(text("oops", 500))
				.mockRejectedValueOnce(new Error("network down"))
				.mockResolvedValueOnce(refreshed("third"))
			const { manager, stored } = makeManager(expired())

			expect(await manager.getAccessToken()).toBeNull()
			expect(await manager.getAccessToken()).toBeNull()
			expect(stored()!.tokens).toBeDefined()
			expect(await manager.getAccessToken()).toBe("third")
		})

		it.each(["getAccessToken", "forceRefreshAccessToken"] as const)(
			"%s: signed out returns null without a request",
			async (method) => {
				const { manager } = makeManager(signedOut)
				expect(await manager[method]()).toBeNull()
				expect(fetchMock).not.toHaveBeenCalled()
			},
		)
	})

	describe("getAuthenticationStatus", () => {
		it("signed out: reads secret storage once, then answers from the cache", async () => {
			const { manager, secrets } = makeManager()

			expect(await manager.getAuthenticationStatus()).toBe(false)
			expect(await manager.getAuthenticationStatus()).toBe(false)
			expect(secrets.get).toHaveBeenCalledTimes(1)
		})

		it("signed in: a later expiry does not make a status read refresh", async () => {
			const { manager } = makeManager(signedIn())
			expect(await manager.getAuthenticationStatus()).toBe(true)

			vi.useFakeTimers({ now: Date.now() + 2 * 3600_000 })
			onTestFinished(() => void vi.useRealTimers())
			expect(await manager.getAuthenticationStatus()).toBe(true)
			expect(fetchMock).not.toHaveBeenCalled()
		})

		it("a failed refresh that keeps the tokens is not cached, so the next read retries", async () => {
			fetchMock.mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce(refreshed("new"))
			const { manager } = makeManager(expired())

			expect(await manager.getAuthenticationStatus()).toBe(false)
			expect(await manager.getAuthenticationStatus()).toBe(true)
		})

		it("a change of the stored record (another window) invalidates the cache", async () => {
			const { manager, secrets, fireSecretChange } = makeManager()

			expect(await manager.getAuthenticationStatus()).toBe(false)
			await secrets.store(KEY, JSON.stringify(signedIn()))
			fireSecretChange("some-other-key")
			expect(await manager.getAuthenticationStatus()).toBe(false)

			fireSecretChange(KEY)
			expect(await manager.getAuthenticationStatus()).toBe(true)
		})
	})

	describe("signOut", () => {
		it("revokes the refresh token, drops the tokens and keeps the host id and client id", async () => {
			fetchMock.mockResolvedValue(new Response(null, { status: 200 }))
			const { manager, stored } = makeManager(signedIn())

			expect(await manager.signOut()).toEqual({ revoked: true })

			expect(sentForm(fetchMock)).toEqual({
				url: "https://auth.openai.com/api/accounts/oauth/revoke",
				form: { token: "old-refresh", token_type_hint: "refresh_token", client_id: CLIENT_ID },
			})
			expect(stored()).toEqual(signedOut)
			expect(stored()!.hostId).toBe(HOST_ID)
			expect(await manager.getAuthenticationStatus()).toBe(false)
		})

		it.each([
			["a server error", () => fetchMock.mockResolvedValue(text("oops", 503))],
			["a network error", () => fetchMock.mockRejectedValue(new Error("offline"))],
		])("on %s still drops the tokens and reports the revocation unconfirmed", async (_name, arrange) => {
			arrange()
			const { manager, stored } = makeManager(signedIn())

			expect(await manager.signOut()).toEqual({ revoked: false })
			expect(stored()).toEqual(signedOut)
		})
	})
})
