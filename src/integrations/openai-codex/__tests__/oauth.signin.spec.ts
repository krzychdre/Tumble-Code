import * as http from "http"
import nock from "nock"

import { OPENAI_CODEX_OAUTH_CONFIG, generateCodeChallenge } from "../oauth"
import { logger } from "../../../utils/logging"
import { CLIENT_ID, HOST_ID, json, makeManager, makeSigner, sentForm, signedIn, text } from "./oauth-fixtures"

const PLAN_SCOPES = "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke"

const signer = makeSigner()

describe("Sign in with ChatGPT", () => {
	let fetchMock: ReturnType<typeof vi.fn>

	beforeEach(() => {
		fetchMock = vi.fn()
		vi.stubGlobal("fetch", fetchMock)
		vi.spyOn(logger, "info").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.unstubAllGlobals()
		vi.restoreAllMocks()
	})

	/** Starts an attempt; the authorization URL's query and the callback that answers it. */
	async function start(manager: ReturnType<typeof makeManager>["manager"]) {
		const url = new URL(await manager.startAuthorizationFlow())
		const query = url.searchParams
		const callback = (fields: Record<string, string>) =>
			new URLSearchParams({ state: query.get("state")!, ...fields })
		return { endpoint: `${url.origin}${url.pathname}`, query, callback }
	}

	/** The token endpoint and the JWKS as OpenAI answers them. */
	function serveSignIn(token: { idToken: string; scope?: string }) {
		fetchMock.mockImplementation(async (url: string) =>
			url === OPENAI_CODEX_OAUTH_CONFIG.jwksUri
				? json(signer.jwks)
				: json({
						access_token: "access",
						refresh_token: "refresh",
						id_token: token.idToken,
						token_type: "Bearer",
						expires_in: 3600,
						scope: token.scope ?? PLAN_SCOPES,
					}),
		)
	}

	describe("authorization request", () => {
		it("first sign-in: creates and stores the host id, registers with dynamic_agent_client", async () => {
			const { manager, stored } = makeManager()

			const { endpoint, query } = await start(manager)

			const hostId = stored()!.hostId
			expect(hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/)
			expect(endpoint).toBe("https://auth.openai.com/api/accounts/authorize")
			expect(Object.fromEntries(query)).toEqual({
				client_id: "dynamic_agent_client",
				agent_name_hint: "Tumble Code",
				ext_agent_host_id: hostId,
				response_type: "code",
				redirect_uri: "http://127.0.0.1:1455/auth/callback",
				scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
				resource: "https://api.openai.com/v1",
				state: expect.any(String),
				nonce: expect.any(String),
				code_challenge_method: "S256",
				code_challenge: expect.any(String),
			})
			expect(query.get("state")).not.toBe(query.get("nonce"))
		})

		it("returning sign-in: the saved client id, host id and email; no name hint, no consent prompt", async () => {
			const { tokens: _signedOut, ...registration } = signedIn()
			const { manager } = makeManager(registration)

			const { query } = await start(manager)

			expect(query.get("client_id")).toBe(CLIENT_ID)
			expect(query.get("ext_agent_host_id")).toBe(HOST_ID)
			expect(query.get("login_hint")).toBe("me@example.com")
			expect(query.has("agent_name_hint")).toBe(false)
			expect(query.has("prompt")).toBe(false)
		})

		it("a stored record of the earlier Codex-client sign-in is deleted and the user registers anew", async () => {
			const legacy = { type: "openai-codex", access_token: "a", refresh_token: "r", expires: Date.now() + 1000 }
			const { manager, stored } = makeManager(legacy)

			expect(await manager.getAccessToken()).toBeNull()
			expect(stored()).toBeUndefined()
			const { query } = await start(manager)

			expect(query.get("client_id")).toBe("dynamic_agent_client")
			expect(stored()).toEqual({ hostId: query.get("ext_agent_host_id") })
		})
	})

	describe("completing the sign-in", () => {
		it("exchanges the code with the issued client id and stores the registration and tokens", async () => {
			const { manager, stored } = makeManager()
			const { query, callback } = await start(manager)
			serveSignIn({ idToken: signer.idToken({ nonce: query.get("nonce") }) })

			await manager.completeAuthorization(callback({ code: "the-code", client_id: CLIENT_ID }))

			const { url, form } = sentForm(fetchMock, 0)
			expect(url).toBe("https://auth.openai.com/api/accounts/oauth/token")
			expect(form).toEqual({
				grant_type: "authorization_code",
				client_id: CLIENT_ID,
				code: "the-code",
				code_verifier: expect.any(String),
				redirect_uri: "http://127.0.0.1:1455/auth/callback",
				resource: "https://api.openai.com/v1",
			})
			expect(generateCodeChallenge(form.code_verifier!)).toBe(query.get("code_challenge"))
			expect(stored()).toEqual({
				hostId: query.get("ext_agent_host_id"),
				clientId: CLIENT_ID,
				subject: "user-sub",
				email: "me@example.com",
				tokens: { access_token: "access", refresh_token: "refresh", expires: expect.any(Number) },
			})
			expect(await manager.getAccessToken()).toBe("access")
		})

		it.each([
			["a foreign signing key", () => ({ key: makeSigner() })],
			["another audience", () => ({ claims: { aud: "oaiapp_other" } })],
			["another issuer", () => ({ claims: { iss: "https://example.com" } })],
			["an expired token", () => ({ claims: { exp: Math.floor(Date.now() / 1000) - 10 } })],
			["another nonce", () => ({ claims: { nonce: "replayed" } })],
		])("rejects an ID token with %s and stores no tokens", async (_name, variant) => {
			const { manager, stored } = makeManager()
			const { query, callback } = await start(manager)
			const { key, claims } = variant() as { key?: ReturnType<typeof makeSigner>; claims?: object }
			const token = (key ?? signer).idToken({ nonce: query.get("nonce"), ...claims })
			serveSignIn({ idToken: token })

			await expect(manager.completeAuthorization(callback({ code: "c", client_id: CLIENT_ID }))).rejects.toThrow()
			expect(stored()!.tokens).toBeUndefined()
		})

		it("rejects a returning sign-in by another account and keeps the stored registration", async () => {
			const registration = signedIn()
			const { manager, stored } = makeManager(registration)
			const { query, callback } = await start(manager)
			serveSignIn({ idToken: signer.idToken({ nonce: query.get("nonce"), sub: "someone-else" }) })

			await expect(manager.completeAuthorization(callback({ code: "c" }))).rejects.toThrow(
				"This sign-in is registered to me@example.com",
			)
			expect(stored()).toEqual(registration)
		})

		it("without the plan-usage scope: keeps the registration, stores no tokens, asks for consent next time", async () => {
			const { manager, stored } = makeManager()
			const first = await start(manager)
			serveSignIn({
				idToken: signer.idToken({ nonce: first.query.get("nonce") }),
				scope: "email offline_access openid profile",
			})

			await expect(
				manager.completeAuthorization(first.callback({ code: "c", client_id: CLIENT_ID })),
			).rejects.toThrow("ChatGPT plan usage was not allowed")
			expect(stored()).toMatchObject({ clientId: CLIENT_ID, planUsageDeclined: true })
			expect(stored()!.tokens).toBeUndefined()

			const second = await start(manager)
			expect(second.query.get("client_id")).toBe(CLIENT_ID)
			expect(second.query.get("prompt")).toBe("consent")

			serveSignIn({ idToken: signer.idToken({ nonce: second.query.get("nonce") }) })
			await manager.completeAuthorization(second.callback({ code: "c" }))
			expect(stored()!.planUsageDeclined).toBeUndefined()
			expect(stored()!.tokens).toBeDefined()
		})

		it.each([
			["another state", { state: "forged", code: "c", client_id: CLIENT_ID }, "State mismatch"],
			["a declined consent", { error: "access_denied" }, "Sign-in was declined"],
			["no issued client id on a new registration", { code: "c" }, "Registration is incomplete"],
		])("stops on %s without exchanging a code", async (_name, fields, message) => {
			const { manager } = makeManager()
			const { callback } = await start(manager)

			await expect(manager.completeAuthorization(callback(fields))).rejects.toThrow(message)
			expect(fetchMock).not.toHaveBeenCalled()
		})

		it("stops when a returning sign-in comes back with another client id", async () => {
			const { manager } = makeManager(signedIn())
			const { callback } = await start(manager)

			await expect(
				manager.completeAuthorization(callback({ code: "c", client_id: "oaiapp_other" })),
			).rejects.toThrow("different client id")
			expect(fetchMock).not.toHaveBeenCalled()
		})

		it("fails with the token endpoint's status and body", async () => {
			const { manager } = makeManager()
			const { callback } = await start(manager)
			fetchMock.mockResolvedValue(text("invalid_grant", 400))

			await expect(manager.completeAuthorization(callback({ code: "c", client_id: CLIENT_ID }))).rejects.toThrow(
				"Token exchange failed: 400",
			)
		})
	})

	it("the loopback listener on 127.0.0.1:1455 completes the sign-in from the browser's redirect", async () => {
		nock.enableNetConnect(/127\.0\.0\.1/)
		onTestFinished(() => nock.disableNetConnect())
		const { manager } = makeManager()
		const { query, callback } = await start(manager)
		serveSignIn({ idToken: signer.idToken({ nonce: query.get("nonce") }) })

		const done = manager.waitForCallback()
		const page = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
			const attempt = () =>
				http
					.get(
						`http://127.0.0.1:1455/auth/callback?${callback({ code: "c", client_id: CLIENT_ID })}`,
						(res) => {
							let body = ""
							res.on("data", (chunk) => (body += chunk))
							res.on("end", () => resolve({ status: res.statusCode, body }))
						},
					)
					.on("error", (error: NodeJS.ErrnoException) =>
						error.code === "ECONNREFUSED" ? setTimeout(attempt, 20) : reject(error),
					)
			attempt()
		})

		expect(page.status).toBe(200)
		expect(page.body).toContain("You're using your ChatGPT plan")
		await expect(done).resolves.toMatchObject({ clientId: CLIENT_ID, email: "me@example.com" })
	})

	it("deletes malformed JSON in loadRegistration() and returns null", async () => {
		const { manager, store } = makeManager()
		store.set("openai-codex-oauth-credentials", "{not valid json")

		expect(await manager.loadRegistration()).toBeNull()
		expect(store.has("openai-codex-oauth-credentials")).toBe(false)
	})

	it("keeps the loopback listener open after a wrong-state request and completes on the real callback", async () => {
		nock.enableNetConnect(/127\.0\.0\.1/)
		onTestFinished(() => nock.disableNetConnect())
		const { manager } = makeManager()
		const { query, callback } = await start(manager)
		serveSignIn({ idToken: signer.idToken({ nonce: query.get("nonce") }) })

		const done = manager.waitForCallback()
		const get = (urlPath: string) =>
			new Promise<{ status?: number; body: string }>((resolve, reject) => {
				const attempt = () =>
					http
						.get({ hostname: "127.0.0.1", port: 1455, path: urlPath, agent: false }, (res) => {
							let body = ""
							res.on("data", (chunk) => (body += chunk))
							res.on("end", () => resolve({ status: res.statusCode, body }))
						})
						.on("error", (error: NodeJS.ErrnoException) =>
							error.code === "ECONNREFUSED" || error.code === "ECONNRESET"
								? setTimeout(attempt, 20)
								: reject(error),
						)
				attempt()
			})

		const bad = await get("/auth/callback?state=wrong&code=fake")
		expect(bad.status).toBe(400)
		expect(bad.body).toContain("State mismatch")

		const good = await get(`/auth/callback?${callback({ code: "c", client_id: CLIENT_ID })}`)
		expect(good.status).toBe(200)
		await expect(done).resolves.toMatchObject({ clientId: CLIENT_ID })
	})

	it("rejects waitForCallback() when cancelAuthorizationFlow() is called", async () => {
		const { manager } = makeManager()
		await start(manager)

		const pending = manager.waitForCallback()
		manager.cancelAuthorizationFlow()

		await expect(pending).rejects.toThrow("Authentication cancelled")
	})
})
