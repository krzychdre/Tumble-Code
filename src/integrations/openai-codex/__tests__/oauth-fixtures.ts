import * as crypto from "crypto"
import type { ExtensionContext } from "vscode"

import { OPENAI_CODEX_OAUTH_CONFIG, OpenAiCodexOAuthManager, type OpenAiCodexRegistration } from "../oauth"

export const KEY = "openai-codex-oauth-credentials"
export const HOST_ID = "urn:uuid:11111111-2222-4333-8444-555555555555"
export const CLIENT_ID = "oaiapp_issued"

/** VS Code secret storage in memory, with the change event another window would fire. */
export function makeContext(initial?: unknown) {
	const store = new Map<string, string>()
	if (initial !== undefined) {
		store.set(KEY, JSON.stringify(initial))
	}
	const changeListeners: Array<(e: { key: string }) => void> = []
	const secrets = {
		get: vi.fn(async (key: string) => store.get(key)),
		store: vi.fn(async (key: string, value: string) => void store.set(key, value)),
		delete: vi.fn(async (key: string) => void store.delete(key)),
		onDidChange: vi.fn((listener: (e: { key: string }) => void) => {
			changeListeners.push(listener)
			return { dispose: vi.fn() }
		}),
	}
	const context = { secrets, subscriptions: [] as unknown[] } as unknown as ExtensionContext
	const fireSecretChange = (key: string) => changeListeners.forEach((listener) => listener({ key }))
	const stored = (): OpenAiCodexRegistration | undefined => (store.has(KEY) ? JSON.parse(store.get(KEY)!) : undefined)
	return { context, secrets, store, stored, fireSecretChange }
}

export function makeManager(initial?: unknown) {
	const harness = makeContext(initial)
	const manager = new OpenAiCodexOAuthManager()
	manager.initialize(harness.context)
	return { manager, ...harness }
}

export const signedIn = (overrides: Partial<OpenAiCodexRegistration["tokens"]> = {}): OpenAiCodexRegistration => ({
	hostId: HOST_ID,
	clientId: CLIENT_ID,
	subject: "user-sub",
	email: "me@example.com",
	tokens: { access_token: "old-access", refresh_token: "old-refresh", expires: Date.now() + 3600_000, ...overrides },
})

export const json = (body: unknown, status = 200) => Response.json(body, { status })
export const text = (body: string, status: number) => new Response(body, { status })

/** The form fields of the n-th fetch call, and its URL. */
export function sentForm(fetchMock: ReturnType<typeof vi.fn>, call = 0) {
	const [url, init] = fetchMock.mock.calls[call]!
	return { url, form: Object.fromEntries(new URLSearchParams(init.body as string)) }
}

/** OpenAI's signing key, played by a key pair made here; its public half is what the JWKS serves. */
export function makeSigner() {
	const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
	const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key-1", alg: "RS256", use: "sig" }] }
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

	function idToken(claims: Record<string, unknown>, privateKeyOverride = privateKey): string {
		const unsigned = `${encode({ alg: "RS256", kid: "key-1", typ: "JWT" })}.${encode({
			iss: OPENAI_CODEX_OAUTH_CONFIG.issuer,
			aud: CLIENT_ID,
			sub: "user-sub",
			email: "me@example.com",
			exp: Math.floor(Date.now() / 1000) + 3600,
			...claims,
		})}`
		const signature = crypto.sign("sha256", Buffer.from(unsigned), privateKeyOverride).toString("base64url")
		return `${unsigned}.${signature}`
	}

	return { jwks, idToken }
}
