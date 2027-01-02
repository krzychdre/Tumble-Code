import { createHash } from "crypto"
import { promisify } from "util"
import { gzip as gzipCallback } from "zlib"

import {
	type AuthService,
	type LlmBlobRef,
	type LlmExchange,
	type LlmExchangeOutcome,
	LLM_EXCHANGE_MAX_COMPRESSED_BYTES,
	llmExchangeOutcomeSchema,
	llmExchangeSchema,
} from "@tumble-code/types"
import { redactSecrets } from "@tumble-code/core/redact"

import { getTumbleCodeApiUrl } from "./config.js"

const gzip = promisify(gzipCallback)

/** How long the recording switch read from the cloud is trusted. */
const RECORDING_FLAG_TTL_MS = 5 * 60_000
/** After a failed read of the switch, how long "off" is assumed before asking again. */
const RECORDING_FLAG_FAILURE_TTL_MS = 60_000
/** Waits before the second and third attempt of an upload. */
const RETRY_DELAYS_MS = [2_000, 8_000]
const REQUEST_TIMEOUT_MS = 60_000
/** Max remembered (originalSha -> redactedSha) blob hash mappings across chain turns. */
const MAX_REDACTED_BLOB_HASH_MAP = 5_000

function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex")
}

interface RecordingFlag {
	identityKey: string
	enabled: boolean
	expiresAt: number
}

interface ClientOptions {
	sleep?: (ms: number) => Promise<void>
	now?: () => number
}

/**
 * The cloud side of LLM exchange recording (the training dataset): whether the
 * signed-in user switched recording on (`GET /api/llm-exchanges/config`), and the
 * uploads of exchanges and their outcomes.
 *
 * Uploads do not use the persistent RetryQueue: it keeps request bodies in
 * workspace state, and a full snapshot of a long conversation is megabytes. A
 * failed upload is retried twice in memory and then reported as failed; the
 * recorder answers that by starting its delta chain again with a full snapshot,
 * so nothing the server lacks is ever referenced.
 */
export class LlmExchangeClient {
	private flag: RecordingFlag | undefined
	private pendingFlag: { identityKey: string; epoch: number; promise: Promise<boolean> } | undefined
	private sessionEpoch = 0
	private lastIdentityKey: string | undefined
	private readonly sleep: (ms: number) => Promise<void>
	private readonly now: () => number
	/** Maps `${userId}\0${orgId}\0${taskId}\0${originalSha}` -> `redactedSha` for blobs modified by redaction. */
	private readonly redactedBlobHashes = new Map<string, string>()

	constructor(
		private readonly authService: AuthService,
		private readonly secretValues: () => readonly string[],
		private readonly log: (...args: unknown[]) => void = () => {},
		options: ClientOptions = {},
	) {
		this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
		this.now = options.now ?? Date.now
	}

	private sessionToken(): string | undefined {
		if (!this.authService.isAuthenticated()) {
			return undefined
		}
		return this.authService.getSessionToken() || undefined
	}

	private sessionIdentity(token: string): string {
		const userInfo = this.authService.getUserInfo?.()
		const orgId = this.authService.getStoredOrganizationId?.() ?? userInfo?.organizationId ?? ""
		if (userInfo?.id) {
			return `user:${userInfo.id}:org:${orgId}`
		}
		return `token:${token}`
	}

	private syncSessionEpoch(): { token: string; identityKey: string; epoch: number } | undefined {
		let token: string | undefined
		let identityKey: string | undefined
		try {
			token = this.sessionToken()
			identityKey = token ? this.sessionIdentity(token) : undefined
		} catch {
			token = undefined
			identityKey = undefined
		}
		if (identityKey !== this.lastIdentityKey) {
			this.sessionEpoch++
			this.lastIdentityKey = identityKey
			this.flag = undefined
			this.pendingFlag = undefined
		}
		if (!token || !identityKey) {
			return undefined
		}
		return { token, identityKey, epoch: this.sessionEpoch }
	}

	private redactedHashScope(token: string): string {
		const userInfo = this.authService.getUserInfo?.()
		const orgId = this.authService.getStoredOrganizationId?.() ?? userInfo?.organizationId ?? ""
		if (userInfo?.id) {
			return `${userInfo.id}\0${orgId}`
		}
		return `token:${token}\0`
	}

	/**
	 * The recording switch as last read for the current session: true, false, or
	 * undefined when it was never read for this session or the reading is stale.
	 * Never throws and never fetches.
	 */
	public getRecordingState(): boolean | undefined {
		const session = this.syncSessionEpoch()
		if (!session) {
			return false
		}
		if (!this.flag || this.flag.identityKey !== session.identityKey || this.flag.expiresAt <= this.now()) {
			return undefined
		}
		return this.flag.enabled
	}

	/** The recording switch, read from the cloud when not known or stale. False when signed out. */
	public async resolveRecordingEnabled(): Promise<boolean> {
		const session = this.syncSessionEpoch()
		if (!session) {
			return false
		}
		const { token, identityKey, epoch } = session
		if (this.flag && this.flag.identityKey === identityKey && this.flag.expiresAt > this.now()) {
			return this.flag.enabled
		}
		if (!this.pendingFlag || this.pendingFlag.identityKey !== identityKey || this.pendingFlag.epoch !== epoch) {
			const entry: { identityKey: string; epoch: number; promise: Promise<boolean> } = {
				identityKey,
				epoch,
				promise: this.fetchRecordingFlag(token, identityKey, epoch).finally(() => {
					if (this.pendingFlag === entry) {
						this.pendingFlag = undefined
					}
				}),
			}
			this.pendingFlag = entry
		}
		return this.pendingFlag.promise
	}

	private async fetchRecordingFlag(token: string, identityKey: string, epoch: number): Promise<boolean> {
		let enabled = false
		let ttl = RECORDING_FLAG_FAILURE_TTL_MS
		try {
			const response = await fetch(`${getTumbleCodeApiUrl()}/api/llm-exchanges/config`, {
				method: "GET",
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(30_000),
			})
			if (response.ok) {
				const body = (await response.json()) as { enabled?: unknown }
				enabled = body?.enabled === true
				ttl = RECORDING_FLAG_TTL_MS
			} else {
				this.log(`[LlmExchangeClient] recording config -> ${response.status}`)
			}
		} catch (error) {
			this.log(`[LlmExchangeClient] recording config failed: ${error}`)
		}
		const current = this.syncSessionEpoch()
		if (current?.identityKey === identityKey && current.epoch === epoch) {
			this.flag = { identityKey, enabled, expiresAt: this.now() + ttl }
			return enabled
		}
		return false
	}

	/**
	 * Upload one exchange. True when the server took it and later exchanges may build on
	 * it; false after a failure, and also when the server asks for a full snapshot (the
	 * delta's base is gone: recordings deleted while the task ran, or another account).
	 */
	public async sendExchange(exchange: LlmExchange): Promise<boolean> {
		const parsed = llmExchangeSchema.safeParse(exchange)
		if (!parsed.success) {
			this.log(`[LlmExchangeClient] invalid exchange: ${parsed.error.message}`)
			return false
		}
		return this.post("llm-exchanges", parsed.data)
	}

	/** Upload what happened to the tool calls of an exchange. */
	public async sendOutcome(outcome: LlmExchangeOutcome): Promise<boolean> {
		const parsed = llmExchangeOutcomeSchema.safeParse(outcome)
		if (!parsed.success) {
			this.log(`[LlmExchangeClient] invalid outcome: ${parsed.error.message}`)
			return false
		}
		return this.post("llm-exchanges/outcome", parsed.data)
	}

	private getRedactedHash(scope: string, taskId: string, originalSha: string): string | undefined {
		const key = `${scope}\0${taskId}\0${originalSha}`
		const value = this.redactedBlobHashes.get(key)
		if (value !== undefined) {
			// Refresh insertion order to keep this map LRU.
			this.redactedBlobHashes.delete(key)
			this.redactedBlobHashes.set(key, value)
		}
		return value
	}

	private applyRedactedHashUpdates(updates: readonly { key: string; sha256?: string }[]): void {
		for (const update of updates) {
			if (update.sha256 === undefined) {
				this.redactedBlobHashes.delete(update.key)
				continue
			}
			this.redactedBlobHashes.delete(update.key)
			this.redactedBlobHashes.set(update.key, update.sha256)
			if (this.redactedBlobHashes.size > MAX_REDACTED_BLOB_HASH_MAP) {
				const oldest = this.redactedBlobHashes.keys().next().value
				if (oldest !== undefined) {
					this.redactedBlobHashes.delete(oldest)
				}
			}
		}
	}

	/**
	 * Recomputes SHA-256 digests and wire body metadata after secret redaction so the
	 * server never rejects redacted exchanges with BlobHashMismatch (HTTP 422). When no
	 * secrets were redacted, the original hashes and byte counts are preserved untouched.
	 * Returns hash-map updates to commit only after the server accepts the upload.
	 */
	private rehashRedactedExchange(
		original: LlmExchange,
		redacted: LlmExchange,
		hashScope: string,
	): { exchange: LlmExchange; hashUpdates: Array<{ key: string; sha256?: string }> } {
		const taskId = redacted.taskId
		const hashUpdates: Array<{ key: string; sha256?: string }> = []
		const localRedactedHashes = new Map<string, string>()
		const blobTextsBySha = new Map<string, string>()

		const fixBlob = (origBlob: LlmBlobRef, redBlob: LlmBlobRef): { blob: LlmBlobRef; changed: boolean } => {
			if (typeof redBlob.text === "string") {
				if (redBlob.text !== origBlob.text) {
					const newSha = sha256Hex(redBlob.text)
					blobTextsBySha.set(newSha, redBlob.text)
					if (newSha !== origBlob.sha256) {
						localRedactedHashes.set(origBlob.sha256, newSha)
						hashUpdates.push({ key: `${hashScope}\0${taskId}\0${origBlob.sha256}`, sha256: newSha })
					}
					return { blob: { ...redBlob, sha256: newSha }, changed: true }
				}
				blobTextsBySha.set(redBlob.sha256, redBlob.text)
				// Unchanged full text: clear any stale redacted mapping (e.g. after secret rotation/removal).
				localRedactedHashes.delete(origBlob.sha256)
				hashUpdates.push({ key: `${hashScope}\0${taskId}\0${origBlob.sha256}` })
				return { blob: redBlob, changed: false }
			}
			const remapped =
				localRedactedHashes.get(redBlob.sha256) ?? this.getRedactedHash(hashScope, taskId, redBlob.sha256)
			if (remapped && remapped !== redBlob.sha256) {
				return { blob: { ...redBlob, sha256: remapped }, changed: true }
			}
			return { blob: redBlob, changed: false }
		}

		const system = fixBlob(original.request.system, redacted.request.system)
		const tools = fixBlob(original.request.tools, redacted.request.tools)

		let wire = redacted.request.wire
		if (wire && original.request.wire) {
			const origWire = original.request.wire
			let wireFieldsChanged = false
			let fields = wire.fields
			if (wire.fields && origWire.fields) {
				let updatedFields: typeof wire.fields | undefined
				for (let i = 0; i < wire.fields.length; i++) {
					const redField = wire.fields[i]!
					const origField = origWire.fields[i]
					if (redField.kind === "blob" && origField?.kind === "blob") {
						const fixed = fixBlob(origField.blob, redField.blob)
						if (fixed.changed) {
							wireFieldsChanged = true
							updatedFields ??= wire.fields.slice()
							updatedFields[i] = { ...redField, blob: fixed.blob }
						}
					} else if (redField !== origField) {
						wireFieldsChanged = true
					}
				}
				if (updatedFields) {
					fields = updatedFields
				}
			}

			if (wireFieldsChanged) {
				let bodySha256 = wire.bodySha256
				let bodyBytes = wire.bodyBytes
				if (fields && fields.every((f) => f.kind !== "array" || f.delta.keep === 0)) {
					try {
						const reconstructed: Record<string, unknown> = {}
						let complete = true
						for (const field of fields) {
							if (field.kind === "value") {
								reconstructed[field.key] = field.value
							} else if (field.kind === "array") {
								reconstructed[field.key] = field.delta.append
							} else {
								const blobText = field.blob.text ?? blobTextsBySha.get(field.blob.sha256)
								if (blobText !== undefined) {
									reconstructed[field.key] = JSON.parse(blobText)
								} else {
									complete = false
									break
								}
							}
						}
						if (complete) {
							const json = JSON.stringify(reconstructed)
							bodySha256 = sha256Hex(json)
							bodyBytes = Buffer.byteLength(json, "utf8")
						}
					} catch {
						// Leave original body metadata if a redacted blob is no longer valid JSON.
					}
				}
				wire = { ...wire, fields, bodySha256, bodyBytes }
			}
		}

		if (!system.changed && !tools.changed && wire === redacted.request.wire) {
			return { exchange: redacted, hashUpdates }
		}
		return {
			exchange: {
				...redacted,
				request: {
					...redacted.request,
					system: system.blob,
					tools: tools.blob,
					...(wire ? { wire } : {}),
				},
			},
			hashUpdates,
		}
	}

	private async post(path: string, payload: unknown): Promise<boolean> {
		const initialSession = this.syncSessionEpoch()
		if (!initialSession) {
			return false
		}
		const { token: initialToken, identityKey: initialIdentity, epoch: initialEpoch } = initialSession
		const hashScope = this.redactedHashScope(initialToken)

		const redacted = redactSecrets(payload, this.secretValues())
		const rehashed =
			path === "llm-exchanges"
				? this.rehashRedactedExchange(payload as LlmExchange, redacted as LlmExchange, hashScope)
				: undefined
		const finalPayload = rehashed ? rehashed.exchange : redacted
		const body = await gzip(Buffer.from(JSON.stringify(finalPayload), "utf8"))
		if (body.byteLength > LLM_EXCHANGE_MAX_COMPRESSED_BYTES) {
			this.log(`[LlmExchangeClient] ${path}: ${body.byteLength} bytes compressed, above the server's limit`)
			return false
		}

		for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
			if (attempt > 0) {
				await this.sleep(RETRY_DELAYS_MS[attempt - 1]!)
			}
			// Read per attempt: a sign-out or account/org switch stops the upload.
			const current = this.syncSessionEpoch()
			if (!current || current.identityKey !== initialIdentity || current.epoch !== initialEpoch) {
				return false
			}
			try {
				const response = await fetch(`${getTumbleCodeApiUrl()}/api/${path}`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${current.token}`,
						"Content-Type": "application/json",
						"Content-Encoding": "gzip",
					},
					body,
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				})
				if (response.ok) {
					const accepted =
						(await this.readAnswer(initialIdentity, initialEpoch, response)).resnapshot !== true
					if (accepted && rehashed) {
						const afterAnswer = this.syncSessionEpoch()
						if (afterAnswer?.identityKey === initialIdentity && afterAnswer.epoch === initialEpoch) {
							this.applyRedactedHashUpdates(rehashed.hashUpdates)
						} else {
							return false
						}
					}
					return accepted
				}
				this.log(`[LlmExchangeClient] POST ${path} -> ${response.status}`)
				// A client error will not succeed on a retry; only 5xx and 429 are retried.
				if (response.status < 500 && response.status !== 429) {
					return false
				}
			} catch (error) {
				this.log(`[LlmExchangeClient] POST ${path} failed: ${error}`)
			}
		}
		return false
	}

	/**
	 * The server answers `recording: false` when the switch was turned off since it was
	 * read, and `resnapshot: true` when the uploaded delta's base is not stored.
	 */
	private async readAnswer(
		identityKey: string,
		epoch: number,
		response: Response,
	): Promise<{ resnapshot?: unknown }> {
		try {
			const body = (await response.json()) as { recording?: unknown; resnapshot?: unknown }
			const current = this.syncSessionEpoch()
			if (
				typeof body?.recording === "boolean" &&
				current?.identityKey === identityKey &&
				current.epoch === epoch
			) {
				this.flag = {
					identityKey,
					enabled: body.recording,
					expiresAt: this.now() + RECORDING_FLAG_TTL_MS,
				}
			}
			return body ?? {}
		} catch {
			// No JSON answer: keep the cached flag.
			return {}
		}
	}
}
