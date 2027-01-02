import { backoffDelayMs } from "@tumble-code/core/backoff"
import type { QueuedRequest, QueueStats, RetryQueueConfig, RetryQueueStorage } from "./types.js"

type AuthHeaderProvider = () => Record<string, string> | undefined

/** Headers that carry a credential; never stored with a queued request. */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"])

const DEFAULT_MAX_TOTAL_BYTES = 1_048_576 // 1 MiB
const DEFAULT_MAX_ITEM_BODY_BYTES = 256 * 1024 // 256 KiB
const DEFAULT_PERSIST_DEBOUNCE_MS = 250

function bodyByteLength(body: RequestInit["body"] | undefined): number {
	if (typeof body === "string") {
		return Buffer.byteLength(body, "utf8")
	}
	if (body instanceof ArrayBuffer) {
		return body.byteLength
	}
	if (ArrayBuffer.isView(body)) {
		return body.byteLength
	}
	return 0
}

function estimateRequestBytes(request: QueuedRequest): number {
	try {
		return Buffer.byteLength(JSON.stringify(request), "utf8")
	} catch {
		return bodyByteLength(request.options?.body)
	}
}

/**
 * The request options as they may be kept: the headers without credentials,
 * as a plain object. The queue is persisted (in the CLI to a JSON file), and
 * a session token kept there outlives the session and is readable by anyone
 * who can read the file. A retry gets fresh credentials from the
 * AuthHeaderProvider instead.
 */
export function withoutCredentials(options: RequestInit): RequestInit {
	const headers: Record<string, string> = {}
	new Headers(options.headers).forEach((value, name) => {
		if (!CREDENTIAL_HEADERS.has(name.toLowerCase())) {
			headers[name] = value
		}
	})
	return { ...options, headers }
}

function hasCredentials(options: RequestInit | undefined): boolean {
	let found = false
	new Headers(options?.headers).forEach((_value, name) => {
		found ||= CREDENTIAL_HEADERS.has(name.toLowerCase())
	})
	return found
}

export interface PersistedRetryQueue {
	userId?: string
	requests: QueuedRequest[]
}

export class RetryQueue {
	private queue: Map<string, QueuedRequest> = new Map()
	private storage: RetryQueueStorage
	private config: RetryQueueConfig
	private log: (...args: unknown[]) => void
	private isProcessing = false
	private retryTimer?: NodeJS.Timeout
	private persistTimer?: NodeJS.Timeout
	private readonly STORAGE_KEY = "roo.retryQueue"
	private authHeaderProvider?: AuthHeaderProvider
	private queuePausedUntil?: number // Timestamp when the queue can resume processing
	private isPaused = false // Manual pause state (e.g., for auth state changes)
	private currentUserId?: string // Track current user ID for conditional clearing
	private hasHadUser = false // Track if we've ever had a user (to distinguish from first login)
	private hasUnownedPersistedRequests = false // Legacy/unowned persisted entries must be cleared on sign-in
	private clearGeneration = 0

	constructor(
		storage: RetryQueueStorage,
		config?: Partial<RetryQueueConfig>,
		log?: (...args: unknown[]) => void,
		authHeaderProvider?: AuthHeaderProvider,
	) {
		this.storage = storage
		this.log = log || console.log
		this.authHeaderProvider = authHeaderProvider

		this.config = {
			maxRetries: 5,
			retryDelay: 60000,
			retryDelayMaxMs: 600000,
			maxQueueSize: 100,
			maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
			maxItemBodyBytes: DEFAULT_MAX_ITEM_BODY_BYTES,
			persistDebounceMs: DEFAULT_PERSIST_DEBOUNCE_MS,
			persistQueue: true,
			networkCheckInterval: 60000,
			requestTimeout: 30000,
			random: Math.random,
			...config,
		}

		this.loadPersistedQueue()
		this.startRetryTimer()
	}

	private loadPersistedQueue(): void {
		if (!this.config.persistQueue) return

		try {
			const stored = this.storage.get<PersistedRetryQueue | QueuedRequest[]>(this.STORAGE_KEY)
			if (!stored) return

			if (Array.isArray(stored)) {
				// Legacy unowned queue format (no userId persisted alongside requests).
				// Mark as unowned so clearIfUserChanged() clears it on sign-in instead
				// of risking sending another user's queued payloads under a new token.
				// Also strip any Authorization/Cookie header kept by older versions.
				const hadCredentials = stored.some((request) => hasCredentials(request.options))
				stored.forEach((request) => {
					this.queue.set(request.id, { ...request, options: withoutCredentials(request.options ?? {}) })
				})
				this.hasUnownedPersistedRequests = stored.length > 0
				const evicted = this.evictToBudgets()
				this.log(`[RetryQueue] Loaded ${this.queue.size} persisted requests from legacy workspace storage`)
				if (hadCredentials || evicted) {
					void this.persistQueue()
				}
				return
			}

			if (typeof stored === "object" && Array.isArray(stored.requests)) {
				const storedUserId =
					typeof stored.userId === "string" && stored.userId.length > 0 ? stored.userId : undefined
				this.currentUserId = storedUserId
				this.hasHadUser = Boolean(storedUserId)
				// A queue written by an older version kept each request's
				// Authorization header: drop it and write the queue back without it.
				const hadCredentials = stored.requests.some((request) => hasCredentials(request.options))
				stored.requests.forEach((request) => {
					this.queue.set(request.id, { ...request, options: withoutCredentials(request.options ?? {}) })
				})
				this.hasUnownedPersistedRequests = !storedUserId && stored.requests.length > 0
				const evicted = this.evictToBudgets()
				this.log(`[RetryQueue] Loaded ${this.queue.size} persisted requests from workspace storage`)
				if (hadCredentials || evicted) {
					void this.persistQueue()
				}
			}
		} catch (error) {
			this.log("[RetryQueue] Failed to load persisted queue:", error)
		}
	}

	private clearPersistTimer(): void {
		if (this.persistTimer) {
			clearTimeout(this.persistTimer)
			this.persistTimer = undefined
		}
	}

	private async schedulePersist(): Promise<void> {
		if (!this.config.persistQueue) return

		const debounceMs = this.config.persistDebounceMs ?? 0
		if (debounceMs <= 0) {
			this.clearPersistTimer()
			await this.persistQueue()
			return
		}

		this.clearPersistTimer()
		this.persistTimer = setTimeout(() => {
			this.persistTimer = undefined
			void this.persistQueue()
		}, debounceMs)
		this.persistTimer.unref?.()
	}

	private evictToBudgets(): boolean {
		const maxTotalBytes = this.config.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
		let evicted = false

		while (this.queue.size > this.config.maxQueueSize) {
			const oldestId = this.queue.keys().next().value
			if (!oldestId) break
			this.queue.delete(oldestId)
			evicted = true
		}

		let totalBytes = 0
		for (const req of this.queue.values()) {
			totalBytes += estimateRequestBytes(req)
		}

		while (totalBytes > maxTotalBytes && this.queue.size > 0) {
			const oldestEntry = this.queue.entries().next().value
			if (!oldestEntry) break
			const [oldestId, oldestRequest] = oldestEntry
			this.queue.delete(oldestId)
			totalBytes -= estimateRequestBytes(oldestRequest)
			evicted = true
		}

		return evicted
	}

	private async persistQueue(): Promise<void> {
		this.clearPersistTimer()
		if (!this.config.persistQueue) return

		try {
			const payload: PersistedRetryQueue = {
				...(this.currentUserId !== undefined ? { userId: this.currentUserId } : {}),
				requests: Array.from(this.queue.values()),
			}
			await this.storage.update(this.STORAGE_KEY, payload)
		} catch (error) {
			this.log("[RetryQueue] Failed to persist queue:", error)
		}
	}

	public async enqueue(
		url: string,
		options: RequestInit,
		type: QueuedRequest["type"] = "other",
		operation?: string,
	): Promise<void> {
		const sanitizedOptions = withoutCredentials(options)
		const maxItemBodyBytes = this.config.maxItemBodyBytes ?? DEFAULT_MAX_ITEM_BODY_BYTES
		const itemBodyBytes = bodyByteLength(sanitizedOptions.body)
		if (itemBodyBytes > maxItemBodyBytes) {
			this.log(
				`[RetryQueue] Dropping oversized request (${itemBodyBytes} bytes > ${maxItemBodyBytes} limit): ${url}`,
			)
			return
		}

		const request: QueuedRequest = {
			id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
			url,
			options: sanitizedOptions,
			timestamp: Date.now(),
			retryCount: 0,
			type,
			operation,
		}

		this.queue.set(request.id, request)
		this.evictToBudgets()
		await this.schedulePersist()

		this.log(`[RetryQueue] Queued request: ${url}`)
	}

	public async retryAll(): Promise<void> {
		if (this.isProcessing) {
			this.log("[RetryQueue] Already processing, skipping retry cycle")
			return
		}

		// Check if the queue is manually paused (e.g., due to auth state)
		if (this.isPaused) {
			this.log("[RetryQueue] Queue is manually paused")
			return
		}

		// Check if the entire queue is paused due to rate limiting
		if (this.queuePausedUntil && Date.now() < this.queuePausedUntil) {
			this.log(`[RetryQueue] Queue is paused until ${new Date(this.queuePausedUntil).toISOString()}`)
			return
		}

		const now = Date.now()
		const requests = Array.from(this.queue.values())
		if (requests.length === 0) {
			return
		}

		// Per-item backoff (R11): only requests whose own failure window has
		// elapsed are retried; a failing request never delays the others.
		const due = requests.filter((request) => (request.nextAttemptAt ?? 0) <= now)
		if (due.length === 0) {
			return
		}

		this.isProcessing = true
		const generation = this.clearGeneration

		try {
			// Sort by timestamp to process in FIFO order (oldest first)
			due.sort((a, b) => a.timestamp - b.timestamp)

			// Process the due requests in FIFO order
			for (const request of due) {
				try {
					const response = await this.retryRequest(request)
					if (this.clearGeneration !== generation) {
						return
					}

					// Check if we got a 429 rate limiting response
					if (response && response.status === 429) {
						const retryAfter = response.headers.get("Retry-After")
						const trimmedRetryAfter = retryAfter?.trim()
						let delayMs: number
						if (trimmedRetryAfter) {
							// Parse Retry-After (could be seconds or a date).
							// Number() only accepts fully-numeric values: parseInt would
							// truncate an ISO-8601 date to its year (e.g. 2026).
							const retryAfterSeconds = Number(trimmedRetryAfter)
							if (Number.isFinite(retryAfterSeconds)) {
								delayMs = retryAfterSeconds * 1000
							} else {
								// Try parsing as a date
								const retryDate = new Date(trimmedRetryAfter)
								if (!isNaN(retryDate.getTime())) {
									delayMs = retryDate.getTime() - Date.now()
								} else {
									delayMs = 60000 // Default to 1 minute if we can't parse
								}
							}
						} else {
							delayMs = backoffDelayMs(request.retryCount, {
								baseMs: this.config.retryDelay,
								capMs: this.config.retryDelayMaxMs,
								random: this.config.random,
							})
						}
						delayMs = Math.max(0, Math.min(delayMs, this.config.retryDelayMaxMs))
						request.retryCount++
						// Pause the entire queue
						this.queuePausedUntil = Date.now() + delayMs
						this.log(`[RetryQueue] Rate limited, pausing entire queue for ${delayMs}ms`)
						if (this.config.maxRetries > 0 && request.retryCount >= this.config.maxRetries) {
							this.log(
								`[RetryQueue] Max retries (${this.config.maxRetries}) reached for request: ${request.url}`,
							)
							this.queue.delete(request.id)
						} else {
							// Keep the request in the queue for later retry
							this.queue.set(request.id, request)
						}
						// Stop processing further requests since the queue is paused
						break
					}

					this.queue.delete(request.id)
				} catch (error) {
					if (this.clearGeneration !== generation) {
						return
					}
					request.retryCount++
					request.lastError = error instanceof Error ? error.message : String(error)

					// Check if we've exceeded max retries
					if (this.config.maxRetries > 0 && request.retryCount >= this.config.maxRetries) {
						this.log(
							`[RetryQueue] Max retries (${this.config.maxRetries}) reached for request: ${request.url}`,
						)
						this.queue.delete(request.id)
					} else {
						// Per-item exponential backoff with equal jitter (R11):
						// only this request waits; the others stay on their own
						// schedules.
						request.nextAttemptAt =
							Date.now() +
							backoffDelayMs(request.retryCount - 1, {
								baseMs: this.config.retryDelay,
								capMs: this.config.retryDelayMaxMs,
								random: this.config.random,
							})
						this.queue.set(request.id, request)
					}
				}
			}

			if (this.clearGeneration !== generation) {
				return
			}
			await this.persistQueue()
		} finally {
			// Always reset the processing flag, even if an error occurs
			this.isProcessing = false
		}
	}

	private async retryRequest(request: QueuedRequest): Promise<Response> {
		this.log(`[RetryQueue] Retrying request: ${request.url}`)

		let headers = { ...request.options.headers }
		if (this.authHeaderProvider) {
			const freshAuthHeaders = this.authHeaderProvider()
			if (freshAuthHeaders) {
				headers = {
					...headers,
					...freshAuthHeaders,
				}
			}
		}

		const controller = new AbortController()
		const timeoutId = setTimeout(() => controller.abort(), this.config.requestTimeout)

		try {
			const response = await fetch(request.url, {
				...request.options,
				signal: controller.signal,
				headers: {
					...headers,
					"X-Retry-Queue": "true",
				},
			})

			clearTimeout(timeoutId)

			// Check for error status codes that should trigger retry
			if (!response.ok) {
				// Handle different status codes appropriately
				if (response.status >= 500) {
					// Server errors (5xx) should be retried
					throw new Error(`Server error: ${response.status} ${response.statusText}`)
				} else if (response.status === 429) {
					// Rate limiting - return response to let caller handle Retry-After
					return response
				} else if (response.status >= 400 && response.status < 500) {
					// Client errors (4xx including 401/403) should NOT be retried
					// These errors indicate problems with the request itself that won't be fixed by retrying
					this.log(`[RetryQueue] Non-retryable client error ${response.status}, removing from queue`)
					return response
				}
			}

			return response
		} catch (error) {
			clearTimeout(timeoutId)
			throw error
		}
	}

	private startRetryTimer(): void {
		if (this.retryTimer) {
			clearInterval(this.retryTimer)
		}

		this.retryTimer = setInterval(() => {
			this.retryAll().catch((error) => {
				this.log("[RetryQueue] Error during retry cycle:", error)
			})
		}, this.config.networkCheckInterval)
	}

	public getStats(): QueueStats {
		const requests = Array.from(this.queue.values())
		const byType: Record<string, number> = {}
		let totalRetries = 0
		let failedRetries = 0

		requests.forEach((request) => {
			byType[request.type] = (byType[request.type] || 0) + 1
			totalRetries += request.retryCount
			if (request.lastError) {
				failedRetries++
			}
		})

		const timestamps = requests.map((r) => r.timestamp)
		const oldestRequest = timestamps.length > 0 ? new Date(Math.min(...timestamps)) : undefined
		const newestRequest = timestamps.length > 0 ? new Date(Math.max(...timestamps)) : undefined

		return {
			totalQueued: requests.length,
			byType,
			oldestRequest,
			newestRequest,
			totalRetries,
			failedRetries,
		}
	}

	public clear(): void {
		this.clearGeneration++
		this.hasUnownedPersistedRequests = false
		this.queue.clear()
		this.persistQueue().catch((error) => {
			this.log("[RetryQueue] Failed to persist after clear:", error)
		})
	}

	/**
	 * Pause the retry queue. When paused, no retries will be processed.
	 * This is useful when auth state is not active or during logout.
	 */
	public pause(): void {
		this.isPaused = true
		this.log("[RetryQueue] Queue paused")
	}

	/**
	 * Resume the retry queue. Retries will be processed again on the next interval.
	 */
	public resume(): void {
		this.isPaused = false
		this.log("[RetryQueue] Queue resumed")
	}

	/**
	 * Conditionally clear the queue based on user ID change.
	 * If newUserId is different from currentUserId, clear the queue.
	 * Returns true if queue was cleared, false otherwise.
	 */
	public clearIfUserChanged(newUserId: string | undefined): boolean {
		// Never retain legacy/unowned persisted requests across any auth transition,
		// including resuming when the new user's ID is still undefined.
		if (this.hasUnownedPersistedRequests) {
			this.log(
				`[RetryQueue] Clearing legacy unowned persisted queue on auth transition for ${newUserId ?? "unknown user"}`,
			)
			this.currentUserId = newUserId
			if (newUserId !== undefined) {
				this.hasHadUser = true
			}
			this.hasUnownedPersistedRequests = false
			this.clear()
			return true
		}

		// First time ever setting a user (initial login)
		if (!this.hasHadUser && newUserId !== undefined) {
			this.currentUserId = newUserId
			this.hasHadUser = true
			if (this.queue.size > 0) {
				void this.persistQueue()
			}
			return false
		}

		// If user IDs are different (including logout case where newUserId is undefined)
		if (this.currentUserId !== newUserId) {
			this.log(`[RetryQueue] User changed from ${this.currentUserId} to ${newUserId}, clearing queue`)
			this.currentUserId = newUserId
			if (newUserId !== undefined) {
				this.hasHadUser = true
			}
			this.clear()
			return true
		}

		return false
	}

	public dispose(): void {
		if (this.retryTimer) {
			clearInterval(this.retryTimer)
			this.retryTimer = undefined
		}
		if (this.persistTimer) {
			void this.persistQueue()
		}
	}
}
