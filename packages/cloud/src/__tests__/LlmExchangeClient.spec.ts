/* eslint-disable @typescript-eslint/no-explicit-any */

// npx vitest run src/__tests__/LlmExchangeClient.spec.ts

import { createHash } from "crypto"
import { gunzipSync } from "zlib"

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

import type { LlmExchange } from "@tumble-code/types"

import { LlmExchangeClient } from "../LlmExchangeClient.js"

vi.mock("../config.js", () => ({ getTumbleCodeApiUrl: () => "https://cloud.example" }))

const mockFetch = vi.fn()
global.fetch = mockFetch as any

const SHA = "a".repeat(64)

const EXCHANGE: LlmExchange = {
	id: "4b0d2f6e-6a7e-4d55-9d36-3c1f0e7a9b10",
	taskId: "task-1",
	sequence: 0,
	occurredAt: 1_760_000_000_000,
	retryAttempt: 0,
	modelId: "glm-5.3",
	request: {
		system: { sha256: SHA, text: "You are Tumble." },
		tools: { sha256: SHA, text: "[]" },
		messages: { keep: 0, append: [{ role: "user", content: "hi" }] },
		messageCount: 1,
		params: {},
	},
	response: { text: "hello" },
	status: "completed",
}

function ok(body: unknown = { success: true }) {
	return { ok: true, status: 200, json: async () => body }
}

describe("LlmExchangeClient", () => {
	let authService: any
	let now: number
	let client: LlmExchangeClient
	const sleep = vi.fn(async (_ms: number) => {})

	beforeEach(() => {
		vi.clearAllMocks()
		now = 1_000_000
		authService = {
			getSessionToken: vi.fn().mockReturnValue("session-token"),
			isAuthenticated: vi.fn().mockReturnValue(true),
		}
		mockFetch.mockResolvedValue(ok())
		client = new LlmExchangeClient(
			authService,
			() => [],
			() => {},
			{ sleep, now: () => now },
		)
	})

	describe("the recording switch", () => {
		it("is unknown until read, then cached for five minutes per session", async () => {
			mockFetch.mockResolvedValue(ok({ enabled: true }))

			expect(client.getRecordingState()).toBeUndefined()
			expect(await client.resolveRecordingEnabled()).toBe(true)
			expect(client.getRecordingState()).toBe(true)
			expect(mockFetch).toHaveBeenCalledWith(
				"https://cloud.example/api/llm-exchanges/config",
				expect.objectContaining({ method: "GET", headers: { Authorization: "Bearer session-token" } }),
			)

			await client.resolveRecordingEnabled()
			expect(mockFetch).toHaveBeenCalledTimes(1)

			now += 5 * 60_000
			expect(client.getRecordingState()).toBeUndefined()

			authService.getSessionToken.mockReturnValue("another-session")
			expect(client.getRecordingState()).toBeUndefined()
		})

		it("caches the recording switch across JWT refreshes for the same user and org, and clears on logout or identity change", async () => {
			authService.getUserInfo = vi.fn().mockReturnValue({ id: "user-1", organizationId: "org-1" })
			authService.getStoredOrganizationId = vi.fn().mockReturnValue("org-1")
			mockFetch.mockResolvedValue(ok({ enabled: true }))

			expect(await client.resolveRecordingEnabled()).toBe(true)
			expect(mockFetch).toHaveBeenCalledTimes(1)

			// Rotating the JWT keeps the cached value for the same user/org
			authService.getSessionToken.mockReturnValue("refreshed-jwt-token")
			expect(client.getRecordingState()).toBe(true)
			expect(await client.resolveRecordingEnabled()).toBe(true)
			expect(mockFetch).toHaveBeenCalledTimes(1)

			// Switching organization invalidates the cache
			authService.getStoredOrganizationId.mockReturnValue("org-2")
			expect(client.getRecordingState()).toBeUndefined()

			// Re-fetch under org-2, then verify logout clears it
			expect(await client.resolveRecordingEnabled()).toBe(true)
			authService.isAuthenticated.mockReturnValue(false)
			expect(client.getRecordingState()).toBe(false)
			authService.isAuthenticated.mockReturnValue(true)
			expect(client.getRecordingState()).toBeUndefined()
		})

		it("reads once for concurrent callers", async () => {
			mockFetch.mockResolvedValue(ok({ enabled: true }))

			const results = await Promise.all([client.resolveRecordingEnabled(), client.resolveRecordingEnabled()])

			expect(results).toEqual([true, true])
			expect(mockFetch).toHaveBeenCalledTimes(1)
		})

		it("is off when signed out, without a request", async () => {
			authService.isAuthenticated.mockReturnValue(false)

			expect(client.getRecordingState()).toBe(false)
			expect(await client.resolveRecordingEnabled()).toBe(false)
			expect(mockFetch).not.toHaveBeenCalled()
		})

		it("is off after a failed read, and asked again a minute later", async () => {
			mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"))

			expect(await client.resolveRecordingEnabled()).toBe(false)
			expect(client.getRecordingState()).toBe(false)

			now += 60_000
			expect(client.getRecordingState()).toBeUndefined()
		})

		it("does not apply User A's in-flight flag after sign-out, account switch, or org switch", async () => {
			let currentUser: { id: string; organizationId: string } | undefined = {
				id: "user-a",
				organizationId: "org-1",
			}
			let currentToken = "token-a"
			let authenticated = true
			authService.isAuthenticated = vi.fn(() => authenticated)
			authService.getSessionToken = vi.fn(() => currentToken)
			authService.getUserInfo = vi.fn(() => currentUser)
			authService.getStoredOrganizationId = vi.fn(() => currentUser?.organizationId)

			const deferred = () => {
				let resolve!: (value: any) => void
				const promise = new Promise<any>((r) => {
					resolve = r
				})
				return { promise, resolve }
			}

			// Case 1: sign-out mid-flight
			const reqSignOut = deferred()
			mockFetch.mockReturnValueOnce(reqSignOut.promise)
			const pSignOut = client.resolveRecordingEnabled()
			authenticated = false
			reqSignOut.resolve(ok({ enabled: true }))
			expect(await pSignOut).toBe(false)
			authenticated = true
			expect(client.getRecordingState()).toBeUndefined()

			// Case 2: account switch mid-flight — User B starts a separate fetch; User A's stale finish does not overwrite User B
			const reqA = deferred()
			const reqB = deferred()
			mockFetch.mockReturnValueOnce(reqA.promise).mockReturnValueOnce(reqB.promise)

			const pA = client.resolveRecordingEnabled()
			currentUser = { id: "user-b", organizationId: "org-1" }
			currentToken = "token-b"
			const pB = client.resolveRecordingEnabled()
			expect(mockFetch).toHaveBeenCalledTimes(3)

			reqB.resolve(ok({ enabled: false }))
			expect(await pB).toBe(false)
			expect(client.getRecordingState()).toBe(false)

			reqA.resolve(ok({ enabled: true }))
			expect(await pA).toBe(false)
			expect(client.getRecordingState()).toBe(false)

			// Case 3: org switch mid-flight — org-1's late true must not leak into org-2 or clear org-2's pending entry
			const reqOrg1 = deferred()
			const reqOrg2 = deferred()
			mockFetch.mockReturnValueOnce(reqOrg1.promise).mockReturnValueOnce(reqOrg2.promise)
			now += 5 * 60_000 // expire cached false for user-b:org-1

			const pOrg1 = client.resolveRecordingEnabled()
			currentUser = { id: "user-b", organizationId: "org-2" }
			const pOrg2a = client.resolveRecordingEnabled()
			const pOrg2b = client.resolveRecordingEnabled()
			expect(mockFetch).toHaveBeenCalledTimes(5)

			// org-1 resolves while org-2 is still pending; must NOT clobber org-2's pendingFlag
			reqOrg1.resolve(ok({ enabled: true }))
			expect(await pOrg1).toBe(false)
			expect(client.getRecordingState()).toBeUndefined()

			// A third org-2 caller still joins org-2's in-flight promise (not duplicated)
			const pOrg2c = client.resolveRecordingEnabled()
			expect(mockFetch).toHaveBeenCalledTimes(5)

			reqOrg2.resolve(ok({ enabled: false }))
			expect(await Promise.all([pOrg2a, pOrg2b, pOrg2c])).toEqual([false, false, false])
			expect(client.getRecordingState()).toBe(false)

			// Case 4: A -> B -> A epoch guard — stale pre-switch request for A cannot overwrite new A's flag
			now += 5 * 60_000
			currentUser = { id: "user-a", organizationId: "org-1" }
			currentToken = "token-a-1"
			const reqA1 = deferred()
			const reqA2 = deferred()
			mockFetch.mockReturnValueOnce(reqA1.promise).mockReturnValueOnce(reqA2.promise)

			const pA1 = client.resolveRecordingEnabled()
			currentUser = { id: "user-b", organizationId: "org-1" }
			currentToken = "token-b"
			expect(client.getRecordingState()).toBeUndefined()
			currentUser = { id: "user-a", organizationId: "org-1" }
			currentToken = "token-a-2"
			const pA2 = client.resolveRecordingEnabled()

			reqA1.resolve(ok({ enabled: true }))
			expect(await pA1).toBe(false)
			expect(client.getRecordingState()).toBeUndefined()

			reqA2.resolve(ok({ enabled: false }))
			expect(await pA2).toBe(false)
			expect(client.getRecordingState()).toBe(false)
		})

		it("returns false safely if authService throws after fetchRecordingFlag finishes", async () => {
			mockFetch.mockResolvedValueOnce(ok({ enabled: true }))
			authService.isAuthenticated
				.mockImplementationOnce(() => true)
				.mockImplementation(() => {
					throw new Error("auth unavailable")
				})
			expect(await client.resolveRecordingEnabled()).toBe(false)
		})
	})

	describe("uploads", () => {
		it("posts the exchange gzip-compressed with the session token", async () => {
			expect(await client.sendExchange(EXCHANGE)).toBe(true)

			const [url, options] = mockFetch.mock.calls[0]!
			expect(url).toBe("https://cloud.example/api/llm-exchanges")
			expect(options.method).toBe("POST")
			expect(options.headers).toEqual({
				Authorization: "Bearer session-token",
				"Content-Type": "application/json",
				"Content-Encoding": "gzip",
			})
			expect(JSON.parse(gunzipSync(options.body).toString("utf8"))).toEqual(EXCHANGE)
		})

		it("posts an outcome to its own path", async () => {
			const outcome = {
				exchangeId: EXCHANGE.id,
				taskId: "task-1",
				toolResults: [{ toolName: "read_file", status: "ok" as const }],
			}

			expect(await client.sendOutcome(outcome)).toBe(true)

			const [url, options] = mockFetch.mock.calls[0]!
			expect(url).toBe("https://cloud.example/api/llm-exchanges/outcome")
			expect(JSON.parse(gunzipSync(options.body).toString("utf8"))).toEqual(outcome)
		})

		it("retries 5xx, 429 and network failures twice, then gives up", async () => {
			mockFetch
				.mockResolvedValueOnce({ ok: false, status: 503 })
				.mockRejectedValueOnce(new TypeError("fetch failed"))
				.mockResolvedValueOnce({ ok: false, status: 429 })

			expect(await client.sendExchange(EXCHANGE)).toBe(false)
			expect(mockFetch).toHaveBeenCalledTimes(3)
			expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2_000, 8_000])
		})

		it("succeeds on a retry", async () => {
			mockFetch.mockResolvedValueOnce({ ok: false, status: 502 }).mockResolvedValueOnce(ok())

			expect(await client.sendExchange(EXCHANGE)).toBe(true)
			expect(mockFetch).toHaveBeenCalledTimes(2)
		})

		it("does not retry a client error", async () => {
			mockFetch.mockResolvedValue({ ok: false, status: 413 })

			expect(await client.sendExchange(EXCHANGE)).toBe(false)
			expect(mockFetch).toHaveBeenCalledTimes(1)
		})

		it("sends nothing signed out, and stops retrying after a sign-out", async () => {
			authService.isAuthenticated.mockReturnValue(false)
			expect(await client.sendExchange(EXCHANGE)).toBe(false)
			expect(mockFetch).not.toHaveBeenCalled()

			authService.isAuthenticated.mockReturnValue(true)
			mockFetch.mockResolvedValueOnce({ ok: false, status: 500 })
			sleep.mockImplementationOnce(async () => authService.isAuthenticated.mockReturnValue(false))
			expect(await client.sendExchange(EXCHANGE)).toBe(false)
			expect(mockFetch).toHaveBeenCalledTimes(1)
		})

		it("refuses an exchange that breaks the contract", async () => {
			const broken = { ...EXCHANGE, request: { ...EXCHANGE.request, system: { sha256: "nope" } } }

			expect(await client.sendExchange(broken as LlmExchange)).toBe(false)
			expect(mockFetch).not.toHaveBeenCalled()
		})

		it("reports an upload the server cannot build on, so the next one is a full snapshot", async () => {
			mockFetch.mockResolvedValue(ok({ success: true, stored: true, recording: true, resnapshot: true }))

			expect(await client.sendExchange(EXCHANGE)).toBe(false)
			expect(mockFetch).toHaveBeenCalledTimes(1)
		})

		it("learns from the answer that recording was switched off", async () => {
			mockFetch.mockResolvedValue(ok({ success: true, stored: false, recording: false }))

			await client.sendExchange(EXCHANGE)

			expect(client.getRecordingState()).toBe(false)
		})

		it("does not overwrite this.flag when account or org switches while readAnswer awaits fetch or json()", async () => {
			let currentUser = { id: "user-a", organizationId: "org-1" }
			let currentToken = "token-a"
			authService.getSessionToken = vi.fn(() => currentToken)
			authService.getUserInfo = vi.fn(() => currentUser)
			authService.getStoredOrganizationId = vi.fn(() => currentUser.organizationId)

			const deferred = () => {
				let resolve!: (value: any) => void
				const promise = new Promise<any>((r) => {
					resolve = r
				})
				return { promise, resolve }
			}

			// Switch account while awaiting fetch()
			const fetchStarted = deferred()
			const fetchDef = deferred()
			mockFetch.mockImplementationOnce(() => {
				fetchStarted.resolve(undefined)
				return fetchDef.promise
			})
			const upload1 = client.sendExchange(EXCHANGE)
			await fetchStarted.promise
			currentUser = { id: "user-b", organizationId: "org-1" }
			currentToken = "token-b"
			fetchDef.resolve(ok({ success: true, stored: false, recording: false }))
			await upload1
			expect(client.getRecordingState()).toBeUndefined()

			// Switch org while awaiting response.json() inside readAnswer()
			const jsonStarted = deferred()
			const jsonDef = deferred()
			mockFetch.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: () => {
					jsonStarted.resolve(undefined)
					return jsonDef.promise
				},
			})
			const upload2 = client.sendExchange(EXCHANGE)
			await jsonStarted.promise
			currentUser = { id: "user-b", organizationId: "org-2" }
			jsonDef.resolve({ success: true, stored: false, recording: true })
			await upload2
			expect(client.getRecordingState()).toBeUndefined()
		})

		it("recomputes blob SHA-256 hashes and wire body metadata after secret redaction", async () => {
			const secret = "super-secret-provider-key-999"
			client = new LlmExchangeClient(
				authService,
				() => [secret],
				() => {},
				{ sleep, now: () => now },
			)
			const sysText = `System prompt with ${secret}`
			const toolsText = JSON.stringify([{ name: "t", desc: secret }])
			const wireToolsJson = JSON.stringify([{ name: "t", token: secret }])
			const origWireBody = JSON.stringify({
				model: "glm-5.3",
				messages: [{ role: "user", content: "hi" }],
				tools: JSON.parse(wireToolsJson),
			})

			const exchangeWithSecrets: LlmExchange = {
				...EXCHANGE,
				request: {
					...EXCHANGE.request,
					system: { sha256: sha256(sysText), text: sysText },
					tools: { sha256: sha256(toolsText), text: toolsText },
					wire: {
						url: "https://api.example/v1/chat/completions",
						format: "openai-chat",
						bodySha256: sha256(origWireBody),
						bodyBytes: Buffer.byteLength(origWireBody, "utf8"),
						fields: [
							{ key: "model", kind: "value", value: "glm-5.3" },
							{
								key: "messages",
								kind: "array",
								delta: { keep: 0, append: [{ role: "user", content: "hi" }] },
							},
							{
								key: "tools",
								kind: "blob",
								blob: { sha256: sha256(wireToolsJson), text: wireToolsJson },
							},
						],
					},
				},
			}

			expect(await client.sendExchange(exchangeWithSecrets)).toBe(true)
			const sent1 = JSON.parse(gunzipSync(mockFetch.mock.calls[0]![1].body).toString("utf8")) as LlmExchange
			expect(sent1.request.system.text).not.toContain(secret)
			expect(sent1.request.system.sha256).toBe(sha256(sent1.request.system.text!))
			expect(sent1.request.tools.text).not.toContain(secret)
			expect(sent1.request.tools.sha256).toBe(sha256(sent1.request.tools.text!))
			const wireBlob = sent1.request.wire!.fields![2] as { kind: "blob"; blob: { sha256: string; text: string } }
			expect(wireBlob.blob.text).not.toContain(secret)
			expect(wireBlob.blob.sha256).toBe(sha256(wireBlob.blob.text))
			const expectedBody = JSON.stringify({
				model: "glm-5.3",
				messages: [{ role: "user", content: "hi" }],
				tools: JSON.parse(wireBlob.blob.text),
			})
			expect(sent1.request.wire!.bodySha256).toBe(sha256(expectedBody))
			expect(sent1.request.wire!.bodyBytes).toBe(Buffer.byteLength(expectedBody, "utf8"))

			// Follow-up exchange referencing original system hash (without text) must be remapped to the redacted hash.
			const followUp: LlmExchange = {
				...EXCHANGE,
				id: "5b0d2f6e-6a7e-4d55-9d36-3c1f0e7a9b11",
				baseId: EXCHANGE.id,
				sequence: 1,
				request: {
					...EXCHANGE.request,
					system: { sha256: sha256(sysText) },
					tools: { sha256: sha256(toolsText) },
				},
			}
			expect(await client.sendExchange(followUp)).toBe(true)
			const sent2 = JSON.parse(gunzipSync(mockFetch.mock.calls[1]![1].body).toString("utf8")) as LlmExchange
			expect(sent2.request.system.sha256).toBe(sent1.request.system.sha256)
			expect(sent2.request.tools.sha256).toBe(sent1.request.tools.sha256)
		})

		it("recomputes wire bodySha256/bodyBytes when a wire blob deduplicates to system/tools text", async () => {
			const secret = "dedup-secret-value-1234"
			client = new LlmExchangeClient(
				authService,
				() => [secret],
				() => {},
				{ sleep, now: () => now },
			)
			const sharedToolsJson = JSON.stringify([{ name: "t", token: secret }])
			const sharedOrigSha = sha256(sharedToolsJson)
			const origWireBody = JSON.stringify({ model: "glm-5.3", tools: JSON.parse(sharedToolsJson) })

			const exchange: LlmExchange = {
				...EXCHANGE,
				request: {
					...EXCHANGE.request,
					tools: { sha256: sharedOrigSha, text: sharedToolsJson },
					wire: {
						url: "https://api.example/v1/chat/completions",
						format: "openai-chat",
						bodySha256: sha256(origWireBody),
						bodyBytes: Buffer.byteLength(origWireBody, "utf8"),
						fields: [
							{ key: "model", kind: "value", value: "glm-5.3" },
							{ key: "tools", kind: "blob", blob: { sha256: sharedOrigSha } },
						],
					},
				},
			}

			expect(await client.sendExchange(exchange)).toBe(true)
			const sent = JSON.parse(gunzipSync(mockFetch.mock.calls[0]![1].body).toString("utf8")) as LlmExchange
			const expectedToolsText = sent.request.tools.text!
			expect(expectedToolsText).not.toContain(secret)
			const expectedBody = JSON.stringify({ model: "glm-5.3", tools: JSON.parse(expectedToolsText) })
			expect(sent.request.wire!.bodySha256).toBe(sha256(expectedBody))
			expect(sent.request.wire!.bodyBytes).toBe(Buffer.byteLength(expectedBody, "utf8"))
		})

		it("does not commit hash mappings on failed uploads and clears stale mappings on clean full snapshots", async () => {
			let activeSecrets = ["rotated-secret-value-99"]
			client = new LlmExchangeClient(
				authService,
				() => activeSecrets,
				() => {},
				{ sleep, now: () => now },
			)
			const sysText = "Prompt with rotated-secret-value-99"
			const origSha = sha256(sysText)
			const fullExchange: LlmExchange = {
				...EXCHANGE,
				request: { ...EXCHANGE.request, system: { sha256: origSha, text: sysText } },
			}
			const refExchange: LlmExchange = {
				...EXCHANGE,
				id: "6b0d2f6e-6a7e-4d55-9d36-3c1f0e7a9b12",
				baseId: EXCHANGE.id,
				sequence: 1,
				request: { ...EXCHANGE.request, system: { sha256: origSha } },
			}

			// Failed upload must NOT poison the hash map.
			mockFetch.mockResolvedValue({ ok: false, status: 500 })
			expect(await client.sendExchange(fullExchange)).toBe(false)
			mockFetch.mockResolvedValue(ok())
			expect(await client.sendExchange(refExchange)).toBe(true)
			const sentAfterFail = JSON.parse(
				gunzipSync(mockFetch.mock.calls.at(-1)![1].body).toString("utf8"),
			) as LlmExchange
			expect(sentAfterFail.request.system.sha256).toBe(origSha)

			// Accepted redacted upload records the mapping; later unredacted full snapshot clears it.
			expect(await client.sendExchange(fullExchange)).toBe(true)
			const redactedSent = JSON.parse(
				gunzipSync(mockFetch.mock.calls.at(-1)![1].body).toString("utf8"),
			) as LlmExchange
			expect(redactedSent.request.system.sha256).not.toBe(origSha)

			activeSecrets = []
			expect(await client.sendExchange(fullExchange)).toBe(true)
			expect(await client.sendExchange(refExchange)).toBe(true)
			const sentAfterClear = JSON.parse(
				gunzipSync(mockFetch.mock.calls.at(-1)![1].body).toString("utf8"),
			) as LlmExchange
			expect(sentAfterClear.request.system.sha256).toBe(origSha)
		})

		it("aborts retries when the active user or org changes during backoff", async () => {
			let currentUser = { id: "user-1", organizationId: "org-1" }
			authService.getUserInfo = vi.fn(() => currentUser)
			authService.getStoredOrganizationId = vi.fn(() => currentUser.organizationId)
			mockFetch.mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce(ok())
			sleep.mockImplementationOnce(async () => {
				currentUser = { id: "user-1", organizationId: "org-2" }
			})

			expect(await client.sendExchange(EXCHANGE)).toBe(false)
			expect(mockFetch).toHaveBeenCalledTimes(1)
		})

		it("scopes redactedBlobHashes by userId and orgId", async () => {
			let currentUser = { id: "user-1", organizationId: "org-1" }
			authService.getUserInfo = vi.fn(() => currentUser)
			authService.getStoredOrganizationId = vi.fn(() => currentUser.organizationId)
			client = new LlmExchangeClient(
				authService,
				() => ["scoped-secret-value-77"],
				() => {},
				{ sleep, now: () => now },
			)
			const sysText = "Prompt with scoped-secret-value-77"
			const origSha = sha256(sysText)
			const fullExchange: LlmExchange = {
				...EXCHANGE,
				request: { ...EXCHANGE.request, system: { sha256: origSha, text: sysText } },
			}
			const refExchange: LlmExchange = {
				...EXCHANGE,
				id: "7b0d2f6e-6a7e-4d55-9d36-3c1f0e7a9b13",
				baseId: EXCHANGE.id,
				sequence: 1,
				request: { ...EXCHANGE.request, system: { sha256: origSha } },
			}

			expect(await client.sendExchange(fullExchange)).toBe(true)
			const org1Full = JSON.parse(
				gunzipSync(mockFetch.mock.calls.at(-1)![1].body).toString("utf8"),
			) as LlmExchange
			expect(org1Full.request.system.sha256).not.toBe(origSha)

			// Same taskId + original sha under org-2 must NOT reuse org-1's redacted hash.
			currentUser = { id: "user-1", organizationId: "org-2" }
			expect(await client.sendExchange(refExchange)).toBe(true)
			const org2Ref = JSON.parse(gunzipSync(mockFetch.mock.calls.at(-1)![1].body).toString("utf8")) as LlmExchange
			expect(org2Ref.request.system.sha256).toBe(origSha)
		})

		it("does not apply redacted hash updates when session epoch changes while awaiting readAnswer (R7-A-M6)", async () => {
			let currentUser = { id: "user-a", organizationId: "org-1" }
			let currentToken = "token-a-1"
			authService.getSessionToken = vi.fn(() => currentToken)
			authService.getUserInfo = vi.fn(() => currentUser)
			authService.getStoredOrganizationId = vi.fn(() => currentUser.organizationId)
			client = new LlmExchangeClient(
				authService,
				() => ["epoch-secret-value-55"],
				() => {},
				{ sleep, now: () => now },
			)
			const sysText = "Prompt with epoch-secret-value-55"
			const origSha = sha256(sysText)
			const fullExchange: LlmExchange = {
				...EXCHANGE,
				request: { ...EXCHANGE.request, system: { sha256: origSha, text: sysText } },
			}
			const refExchange: LlmExchange = {
				...EXCHANGE,
				id: "8b0d2f6e-6a7e-4d55-9d36-3c1f0e7a9b14",
				baseId: EXCHANGE.id,
				sequence: 1,
				request: { ...EXCHANGE.request, system: { sha256: origSha } },
			}

			let jsonStartedResolve!: () => void
			const jsonStarted = new Promise<void>((resolve) => {
				jsonStartedResolve = resolve
			})
			let jsonDefResolve!: (value: unknown) => void
			const jsonDef = new Promise<unknown>((resolve) => {
				jsonDefResolve = resolve
			})
			mockFetch.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: () => {
					jsonStartedResolve()
					return jsonDef
				},
			})

			const upload = client.sendExchange(fullExchange)
			await jsonStarted
			// A -> B -> A epoch bump while readAnswer awaits response.json()
			currentUser = { id: "user-b", organizationId: "org-2" }
			currentToken = "token-b"
			expect(client.getRecordingState()).toBeUndefined()
			currentUser = { id: "user-a", organizationId: "org-1" }
			currentToken = "token-a-2"
			jsonDefResolve({ success: true, stored: true, recording: true })
			expect(await upload).toBe(false)

			// Stale upload must NOT have committed the redacted hash mapping for user-a/org-1.
			mockFetch.mockResolvedValueOnce(ok())
			expect(await client.sendExchange(refExchange)).toBe(true)
			const refSent = JSON.parse(gunzipSync(mockFetch.mock.calls.at(-1)![1].body).toString("utf8")) as LlmExchange
			expect(refSent.request.system.sha256).toBe(origSha)
		})
	})
})
