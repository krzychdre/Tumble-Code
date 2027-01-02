import * as crypto from "crypto"
import * as http from "http"
import { URL } from "url"
import type { ExtensionContext } from "vscode"
import { z } from "zod"
import { CONTROL_REQUEST_TIMEOUT_MS } from "../../api/providers/utils/timeout-config"
import { logger } from "../../utils/logging"

/**
 * Sign in with ChatGPT, ChatGPT plan usage for open-source clients
 * (developers.openai.com/siwc/token-sharing-open-source). The first sign-in registers
 * a client with `dynamic_agent_client`; later sign-ins, refreshes and revocation use
 * the issued client id.
 */
export const OPENAI_CODEX_OAUTH_CONFIG = {
	issuer: "https://auth.openai.com",
	authorizationEndpoint: "https://auth.openai.com/api/accounts/authorize",
	tokenEndpoint: "https://auth.openai.com/api/accounts/oauth/token",
	revocationEndpoint: "https://auth.openai.com/api/accounts/oauth/revoke",
	jwksUri: "https://auth.openai.com/.well-known/jwks.json",
	registrationClientId: "dynamic_agent_client",
	agentName: "Tumble Code",
	scopes: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
	planUsageScope: "chatgpt.tokens.use.direct",
	resource: "https://api.openai.com/v1",
	redirectUri: "http://127.0.0.1:1455/auth/callback",
	callbackPort: 1455,
} as const

/** Where requests that use the ChatGPT plan go: the public Responses API. */
export const CHATGPT_PLAN_API_BASE_URL = OPENAI_CODEX_OAUTH_CONFIG.resource

export const CHATGPT_USAGE_SETTINGS_URL = "https://chatgpt.com/settings/usage"

// A record of the earlier Codex-client sign-in under this key fails the schema and is deleted.
const OPENAI_CODEX_CREDENTIALS_KEY = "openai-codex-oauth-credentials"

const tokensSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1),
	/** Milliseconds since epoch. */
	expires: z.number(),
})

/**
 * This host's registration: the host id is created before the first sign-in and kept for
 * good, the issued client id and account from the first sign-in on. Signing out removes
 * only `tokens`.
 */
const registrationSchema = z.object({
	hostId: z.string().min(1),
	clientId: z.string().min(1).optional(),
	subject: z.string().optional(),
	email: z.string().optional(),
	/** The last sign-in did not grant plan usage; the next one asks for consent again. */
	planUsageDeclined: z.boolean().optional(),
	tokens: tokensSchema.optional(),
})

export type OpenAiCodexRegistration = z.infer<typeof registrationSchema>

const tokenResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1),
	id_token: z.string().min(1),
	expires_in: z.number(),
	scope: z.string(),
})

const refreshResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1),
	expires_in: z.number(),
})

/** Refresh error codes after which the refresh token can never work again. */
const UNUSABLE_REFRESH_TOKEN_CODES = new Set([
	"invalid_grant",
	"invalid_refresh_token",
	"token_expired",
	"refresh_token_expired",
	"refresh_token_invalidated",
	"refresh_token_reused",
])

export class OpenAiCodexOAuthTokenError extends Error {
	constructor(
		message: string,
		public readonly errorCode?: string,
	) {
		super(message)
		this.name = "OpenAiCodexOAuthTokenError"
	}
}

/** The machine-readable code of an OAuth error body: `error` as a string, or `error.code`. */
function oauthErrorCode(body: string): string | undefined {
	try {
		const json = JSON.parse(body)
		return typeof json.error === "string" ? json.error : json.error?.code
	} catch {
		return undefined
	}
}

function randomUrlSafe(): string {
	return crypto.randomBytes(32).toString("base64url")
}

export function generateCodeChallenge(verifier: string): string {
	return crypto.createHash("sha256").update(verifier).digest("base64url")
}

export interface AuthorizationRequest {
	codeChallenge: string
	state: string
	nonce: string
	registration: OpenAiCodexRegistration
}

export function buildAuthorizationUrl({ codeChallenge, state, nonce, registration }: AuthorizationRequest): string {
	const { clientId, email, hostId, planUsageDeclined } = registration
	const params = new URLSearchParams({
		client_id: clientId ?? OPENAI_CODEX_OAUTH_CONFIG.registrationClientId,
		...(clientId ? {} : { agent_name_hint: OPENAI_CODEX_OAUTH_CONFIG.agentName }),
		ext_agent_host_id: hostId,
		...(clientId && email ? { login_hint: email } : {}),
		response_type: "code",
		redirect_uri: OPENAI_CODEX_OAUTH_CONFIG.redirectUri,
		scope: OPENAI_CODEX_OAUTH_CONFIG.scopes,
		resource: OPENAI_CODEX_OAUTH_CONFIG.resource,
		state,
		nonce,
		code_challenge_method: "S256",
		code_challenge: codeChallenge,
		...(planUsageDeclined ? { prompt: "consent" } : {}),
	})
	return `${OPENAI_CODEX_OAUTH_CONFIG.authorizationEndpoint}?${params.toString()}`
}

/**
 * Checks the callback of one attempt and returns the code and the client id to exchange it
 * with: the saved one on a returning sign-in, the issued one on a new registration.
 */
export function readCallback(
	params: URLSearchParams,
	pending: { state: string; clientId?: string },
): { code: string; clientId: string } {
	if (params.get("state") !== pending.state) {
		throw new Error("State mismatch")
	}
	const error = params.get("error")
	if (error === "access_denied") {
		throw new Error(
			"Sign-in was declined. Sign in again and allow Tumble Code to use your ChatGPT plan to use this provider.",
		)
	}
	if (error) {
		throw new Error(`OAuth error: ${error}`)
	}
	const code = params.get("code")
	if (!code) {
		throw new Error("Missing code parameter")
	}
	const returnedClientId = params.get("client_id")
	if (pending.clientId && returnedClientId && returnedClientId !== pending.clientId) {
		throw new Error("The sign-in returned a different client id than this registration")
	}
	const clientId = pending.clientId ?? returnedClientId
	if (!clientId) {
		throw new Error("Registration is incomplete: the sign-in returned no client id")
	}
	return { code, clientId }
}

function postForm(url: string, fields: Record<string, string>): Promise<Response> {
	return fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(fields).toString(),
		signal: AbortSignal.timeout(CONTROL_REQUEST_TIMEOUT_MS),
	})
}

function decodeJwtPart(part: string): any {
	return JSON.parse(Buffer.from(part, "base64url").toString("utf-8"))
}

/**
 * Validates the ID token: RS256 signature against OpenAI's JWKS, issuer, audience (the
 * issued client id), expiry and the attempt's nonce. Returns the verified identity.
 */
export async function verifyIdToken(
	idToken: string,
	expected: { clientId: string; nonce: string },
): Promise<{ subject: string; email?: string }> {
	const parts = idToken.split(".")
	if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
		throw new Error("The ID token is malformed")
	}
	const [headerPart, payloadPart, signaturePart] = parts
	const header = decodeJwtPart(headerPart)
	const claims = decodeJwtPart(payloadPart)

	const jwksResponse = await fetch(OPENAI_CODEX_OAUTH_CONFIG.jwksUri, {
		signal: AbortSignal.timeout(CONTROL_REQUEST_TIMEOUT_MS),
	})
	if (!jwksResponse.ok) {
		throw new Error(`Could not load OpenAI's signing keys: ${jwksResponse.status}`)
	}
	const { keys } = (await jwksResponse.json()) as { keys: Array<crypto.JsonWebKey & { kid: string }> }
	const jwk = keys.find((key) => key.kid === header.kid)
	const signatureValid =
		header.alg === "RS256" &&
		jwk !== undefined &&
		crypto.verify(
			"sha256",
			Buffer.from(`${headerPart}.${payloadPart}`),
			crypto.createPublicKey({ key: jwk, format: "jwk" }),
			Buffer.from(signaturePart!, "base64url"),
		)
	if (!signatureValid) {
		throw new Error("The ID token signature is not valid")
	}

	const audiences: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
	if (claims.iss !== OPENAI_CODEX_OAUTH_CONFIG.issuer) {
		throw new Error("The ID token has an unexpected issuer")
	}
	if (!audiences.includes(expected.clientId)) {
		throw new Error("The ID token was issued for another client")
	}
	if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now()) {
		throw new Error("The ID token has expired")
	}
	if (claims.nonce !== expected.nonce) {
		throw new Error("The ID token nonce does not match this sign-in")
	}
	return { subject: claims.sub, email: claims.email }
}

/** Exchanges the code; the tokens and the granted scopes as the token endpoint returns them. */
export async function exchangeCodeForTokens(params: {
	code: string
	codeVerifier: string
	clientId: string
}): Promise<z.infer<typeof tokenResponseSchema>> {
	const response = await postForm(OPENAI_CODEX_OAUTH_CONFIG.tokenEndpoint, {
		grant_type: "authorization_code",
		client_id: params.clientId,
		code: params.code,
		code_verifier: params.codeVerifier,
		redirect_uri: OPENAI_CODEX_OAUTH_CONFIG.redirectUri,
		resource: OPENAI_CODEX_OAUTH_CONFIG.resource,
	})
	if (!response.ok) {
		const errorText = await response.text()
		throw new Error(`Token exchange failed: ${response.status} ${response.statusText} - ${errorText}`)
	}
	return tokenResponseSchema.parse(await response.json())
}

export async function refreshTokens(
	clientId: string,
	tokens: z.infer<typeof tokensSchema>,
): Promise<z.infer<typeof tokensSchema>> {
	const response = await postForm(OPENAI_CODEX_OAUTH_CONFIG.tokenEndpoint, {
		grant_type: "refresh_token",
		client_id: clientId,
		refresh_token: tokens.refresh_token,
		resource: OPENAI_CODEX_OAUTH_CONFIG.resource,
	})
	if (!response.ok) {
		const errorText = await response.text()
		throw new OpenAiCodexOAuthTokenError(
			`Token refresh failed: ${response.status} ${response.statusText} - ${errorText}`,
			oauthErrorCode(errorText),
		)
	}
	const data = refreshResponseSchema.parse(await response.json())
	return {
		access_token: data.access_token,
		refresh_token: data.refresh_token,
		expires: Date.now() + data.expires_in * 1000,
	}
}

/** Refreshes 5 minutes before the access token expires. */
export function isTokenExpired(tokens: z.infer<typeof tokensSchema>): boolean {
	return Date.now() >= tokens.expires - 5 * 60 * 1000
}

const SIGN_IN_PAGE = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Signed in with ChatGPT</title>
<style>
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex;
    justify-content: center;
    align-items: center;
    height: 100vh;
    margin: 0;
    background: linear-gradient(135deg, #10a37f 0%, #0d8f6f 100%);
    color: white;
  }
  .container {
    text-align: center;
    padding: 2rem;
  }
  h1 { font-size: 2rem; margin-bottom: 1rem; }
  p { opacity: 0.9; }
</style>
</head>
<body>
<div class="container">
<h1>&#10003; You're using your ChatGPT plan</h1>
<p>You can close this window and return to VS Code or the Tumble CLI.</p>
</div>
<script>setTimeout(() => window.close(), 3000);</script>
</body>
</html>`

export class OpenAiCodexOAuthManager {
	private context: ExtensionContext | null = null
	private registration: OpenAiCodexRegistration | null = null
	private refreshPromise: Promise<string | null> | null = null
	/**
	 * Cached answer of {@link getAuthenticationStatus}; `undefined` means unknown. Kept in
	 * sync by saveRegistration and reset when the stored record changes outside this manager.
	 */
	private authStatus: boolean | undefined
	private pendingAuth: {
		codeVerifier: string
		state: string
		nonce: string
		server?: http.Server
		reject?: (error: Error) => void
	} | null = null

	initialize(context: ExtensionContext): void {
		this.context = context
		this.registration = null
		this.authStatus = undefined

		// Another window (same secret storage) may sign in or out. The CLI's vscode shim has no onDidChange.
		const subscription = context.secrets.onDidChange?.((event) => {
			if (event.key === OPENAI_CODEX_CREDENTIALS_KEY) {
				this.registration = null
				this.authStatus = undefined
			}
		})
		if (subscription) {
			context.subscriptions.push(subscription)
		}
	}

	private get secrets() {
		if (!this.context) {
			throw new Error("OAuth manager not initialized")
		}
		return this.context.secrets
	}

	/** The stored record; a record that does not parse is deleted and reads as none. */
	async loadRegistration(): Promise<OpenAiCodexRegistration | null> {
		if (this.registration) {
			return this.registration
		}
		const stored = await this.secrets.get(OPENAI_CODEX_CREDENTIALS_KEY)
		if (!stored) {
			return null
		}
		let raw: unknown
		try {
			raw = JSON.parse(stored)
		} catch {
			logger.info("[openai-codex-oauth] Stored sign-in is malformed JSON; deleting it")
			await this.secrets.delete(OPENAI_CODEX_CREDENTIALS_KEY)
			return null
		}
		const parsed = registrationSchema.safeParse(raw)
		if (!parsed.success) {
			logger.info("[openai-codex-oauth] Stored sign-in is from an earlier sign-in method; deleting it")
			await this.secrets.delete(OPENAI_CODEX_CREDENTIALS_KEY)
			return null
		}
		this.registration = parsed.data
		return this.registration
	}

	private async saveRegistration(registration: OpenAiCodexRegistration): Promise<void> {
		await this.secrets.store(OPENAI_CODEX_CREDENTIALS_KEY, JSON.stringify(registration))
		this.registration = registration
		this.authStatus = registration.tokens !== undefined
	}

	/** Drops the tokens and keeps the host id and the registration. */
	private async dropTokens(registration: OpenAiCodexRegistration): Promise<void> {
		const { tokens: _dropped, ...rest } = registration
		await this.saveRegistration(rest)
	}

	/** A valid access token, refreshed when it is about to expire; null when signed out. */
	async getAccessToken(): Promise<string | null> {
		const registration = await this.loadRegistration()
		if (!registration?.tokens) {
			return null
		}
		if (isTokenExpired(registration.tokens)) {
			return this.refresh(false)
		}
		return registration.tokens.access_token
	}

	/** Refreshes even when the access token has not expired, after the server refused it. */
	async forceRefreshAccessToken(): Promise<string | null> {
		const registration = await this.loadRegistration()
		return registration?.tokens ? this.refresh(true) : null
	}

	/**
	 * One refresh shared by concurrent callers. The tokens are dropped only when the refresh
	 * token can never work again; other failures keep them for the next try.
	 */
	private refresh(forced: boolean): Promise<string | null> {
		this.refreshPromise ??= this.runRefresh(forced).finally(() => {
			this.refreshPromise = null
		})
		return this.refreshPromise
	}

	private async runRefresh(forced: boolean): Promise<string | null> {
		const registration = await this.loadRegistration()
		if (!registration?.clientId || !registration.tokens) {
			return null
		}
		logger.info(`[openai-codex-oauth] ${forced ? "Forcing token refresh" : "Access token expired, refreshing"}`)
		try {
			const tokens = await refreshTokens(registration.clientId, registration.tokens)
			await this.saveRegistration({ ...registration, tokens })
			return tokens.access_token
		} catch (error) {
			logger.error(`[openai-codex-oauth] Token refresh failed: ${error instanceof Error ? error.message : error}`)
			if (
				error instanceof OpenAiCodexOAuthTokenError &&
				UNUSABLE_REFRESH_TOKEN_CODES.has(error.errorCode ?? "")
			) {
				await this.dropTokens(registration)
			}
			return null
		}
	}

	async getEmail(): Promise<string | null> {
		return (await this.loadRegistration())?.email ?? null
	}

	async isAuthenticated(): Promise<boolean> {
		return (await this.getAccessToken()) !== null
	}

	/**
	 * Cheap sign-in check for UI state (the webview state is rebuilt on every push). Answers
	 * from a cache once the status is known. Only definitive answers are cached: a valid
	 * token, or no stored tokens at all; a refresh that failed with the tokens still stored
	 * may be transient, so the next call tries again.
	 */
	async getAuthenticationStatus(): Promise<boolean> {
		if (this.authStatus !== undefined) {
			return this.authStatus
		}
		const authenticated = await this.isAuthenticated()
		if (authenticated || !this.registration?.tokens) {
			this.authStatus = authenticated
		}
		return authenticated
	}

	/**
	 * Starts an attempt and returns the URL to open. The host id is created and stored
	 * before the first sign-in.
	 */
	async startAuthorizationFlow(): Promise<string> {
		this.cancelAuthorizationFlow()

		let registration = await this.loadRegistration()
		if (!registration) {
			registration = { hostId: `urn:uuid:${crypto.randomUUID()}` }
			await this.saveRegistration(registration)
		}

		const codeVerifier = randomUrlSafe()
		const state = randomUrlSafe()
		const nonce = randomUrlSafe()
		this.pendingAuth = { codeVerifier, state, nonce }

		return buildAuthorizationUrl({ codeChallenge: generateCodeChallenge(codeVerifier), state, nonce, registration })
	}

	/**
	 * Completes the attempt from its callback parameters: exchanges the code, validates the
	 * ID token, the account and the plan-usage scope, then stores the registration.
	 */
	async completeAuthorization(params: URLSearchParams): Promise<OpenAiCodexRegistration> {
		const pending = this.pendingAuth!
		const registration = (await this.loadRegistration())!
		const { code, clientId } = readCallback(params, { state: pending.state, clientId: registration.clientId })

		const response = await exchangeCodeForTokens({ code, codeVerifier: pending.codeVerifier, clientId })
		const identity = await verifyIdToken(response.id_token, { clientId, nonce: pending.nonce })
		if (registration.subject && registration.subject !== identity.subject) {
			throw new Error(
				`This sign-in is registered to ${registration.email ?? "another ChatGPT account"}; sign in with that account.`,
			)
		}

		const account = { hostId: registration.hostId, clientId, subject: identity.subject, email: identity.email }
		if (!response.scope.split(" ").includes(OPENAI_CODEX_OAUTH_CONFIG.planUsageScope)) {
			await this.saveRegistration({ ...account, planUsageDeclined: true })
			throw new Error(
				"ChatGPT plan usage was not allowed for Tumble Code. Sign in again and allow it to use this provider.",
			)
		}

		const signedIn: OpenAiCodexRegistration = {
			...account,
			tokens: {
				access_token: response.access_token,
				refresh_token: response.refresh_token,
				expires: Date.now() + response.expires_in * 1000,
			},
		}
		await this.saveRegistration(signedIn)
		return signedIn
	}

	/**
	 * Listens on the loopback callback until the browser returns, then completes the
	 * attempt. Resolves with the stored registration.
	 */
	waitForCallback(): Promise<OpenAiCodexRegistration> {
		if (!this.pendingAuth) {
			throw new Error("No pending authorization flow")
		}
		const pending = this.pendingAuth
		pending.server?.close()

		return new Promise((resolve, reject) => {
			let settled = false
			const settleResolve = (registration: OpenAiCodexRegistration) => {
				if (settled) return
				settled = true
				resolve(registration)
			}
			const settleReject = (error: unknown) => {
				if (settled) return
				settled = true
				reject(error)
			}

			const server = http.createServer(async (req, res) => {
				let url: URL
				try {
					url = new URL(req.url ?? "", OPENAI_CODEX_OAUTH_CONFIG.redirectUri)
				} catch {
					res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
					res.end("Invalid request URL")
					return
				}
				if (url.pathname !== "/auth/callback") {
					res.writeHead(404)
					res.end("Not Found")
					return
				}
				if (url.searchParams.get("state") !== pending.state) {
					res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
					res.end("Sign-in failed: State mismatch")
					return
				}
				try {
					const registration = await this.completeAuthorization(url.searchParams)
					res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
					res.end(SIGN_IN_PAGE)
					settleResolve(registration)
				} catch (error) {
					res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
					res.end(`Sign-in failed: ${error instanceof Error ? error.message : error}`)
					settleReject(error)
				} finally {
					if (this.pendingAuth === pending) {
						this.pendingAuth = null
					}
					server.close()
				}
			})

			// Store server and reject before listen() so cancelAuthorizationFlow() can
			// always abort the listen attempt and reject this promise.
			pending.server = server
			pending.reject = settleReject

			server.on("error", (err: NodeJS.ErrnoException) => {
				if (this.pendingAuth === pending) {
					this.pendingAuth = null
				}
				settleReject(
					err.code === "EADDRINUSE"
						? new Error(
								`Port ${OPENAI_CODEX_OAUTH_CONFIG.callbackPort} is already in use. ` +
									`Please close any other applications using this port and try again.`,
							)
						: err,
				)
			})

			const timeout = setTimeout(
				() => {
					if (this.pendingAuth === pending) {
						this.pendingAuth = null
					}
					server.close()
					settleReject(new Error("Authentication timed out"))
				},
				5 * 60 * 1000,
			)
			server.on("close", () => clearTimeout(timeout))

			server.listen(OPENAI_CODEX_OAUTH_CONFIG.callbackPort, "127.0.0.1", () => {
				if (this.pendingAuth !== pending) {
					server.close()
				}
			})
		})
	}

	cancelAuthorizationFlow(): void {
		const pending = this.pendingAuth
		this.pendingAuth = null
		pending?.server?.close()
		pending?.reject?.(new Error("Authentication cancelled"))
	}

	/**
	 * Revokes the refresh token, then drops the tokens either way, keeping the registration
	 * for the next sign-in. `revoked: false` means OpenAI did not confirm the revocation.
	 */
	async signOut(): Promise<{ revoked: boolean }> {
		const registration = await this.loadRegistration()
		if (!registration?.tokens) {
			return { revoked: true }
		}
		let revoked = false
		try {
			const response = await postForm(OPENAI_CODEX_OAUTH_CONFIG.revocationEndpoint, {
				token: registration.tokens.refresh_token,
				token_type_hint: "refresh_token",
				client_id: registration.clientId!,
			})
			revoked = response.ok
		} catch (error) {
			logger.error(`[openai-codex-oauth] Revocation failed: ${error instanceof Error ? error.message : error}`)
		}
		await this.dropTokens(registration)
		return { revoked }
	}
}

export const openAiCodexOAuthManager = new OpenAiCodexOAuthManager()
