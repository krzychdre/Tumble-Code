import { QdrantClient, Schemas } from "@qdrant/js-client-rest"
import { createHash } from "crypto"
import * as path from "path"
import { v5 as uuidv5 } from "uuid"
import { IVectorStore } from "../interfaces/vector-store"
import { Payload, VectorStoreSearchResult } from "../interfaces"
import { DEFAULT_MAX_SEARCH_RESULTS, DEFAULT_SEARCH_MIN_SCORE, QDRANT_CODE_BLOCK_NAMESPACE } from "../constants"
import { t } from "../../../i18n"
import { logger } from "../../../utils/logging"

/**
 * Pulls Qdrant's own explanation out of a client error.
 *
 * `@qdrant/js-client-rest` reports every 4xx/5xx through an `ApiError` built as
 * `super(response.statusText)`, so `error.message` is just "Bad Request" while the reason
 * Qdrant refused the request ("Vector dimension error: expected dim: 1024, got 768",
 * "Index already exists", ...) sits on the `data` payload that nothing reads.
 */
export function extractQdrantErrorDetail(error: unknown): string | undefined {
	const data =
		(error as { data?: unknown } | null)?.data ??
		(error as { response?: { data?: unknown } } | null)?.response?.data

	if (data === undefined || data === null) {
		return undefined
	}

	if (typeof data === "string") {
		return data.trim() || undefined
	}

	const status = (data as { status?: unknown }).status

	if (typeof status === "string" && status) {
		return status
	}

	if (status && typeof status === "object") {
		const reason = (status as { error?: unknown }).error
		if (typeof reason === "string" && reason) {
			return reason
		}
	}

	try {
		const serialized = JSON.stringify(data)
		return serialized && serialized !== "{}" ? serialized : undefined
	} catch {
		return undefined
	}
}

/**
 * Formats a Qdrant client error as a message that says what actually went wrong.
 */
export function describeQdrantError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error)
	const detail = extractQdrantErrorDetail(error)

	if (!detail || message.includes(detail)) {
		return message
	}

	return message ? `${message}: ${detail}` : detail
}

/**
 * Returns a rethrowable error whose message carries Qdrant's explanation, keeping the original
 * as `cause` and copying the status code that error handling upstream reads.
 */
function withQdrantDetail(error: unknown): unknown {
	const described = describeQdrantError(error)

	if (!(error instanceof Error) || error.message === described) {
		return error
	}

	const detailed = new Error(described, { cause: error })
	const status = (error as { status?: unknown }).status

	if (status !== undefined) {
		;(detailed as { status?: unknown }).status = status
	}

	return detailed
}

export interface QdrantVectorStoreOptions {
	/**
	 * Prefix the indexing pipeline puts in front of every code chunk before embedding it (the
	 * model's document prefix, "" for most models). Stored on the metadata point as
	 * `document_prefix`, so a collection whose vectors were embedded with a different input is
	 * recognized and rebuilt: vectors of differently prefixed chunks must not be mixed.
	 */
	documentPrefix: string
	/**
	 * Prefix the vectors of an index without a `document_prefix` marker were embedded with.
	 * Before 2026-09-25 indexing also put the model's query prefix in front of every code chunk
	 * (nomic-embed-code), so this is the configured model's query prefix, or undefined for a
	 * model without one (whose old vectors are identical to new ones).
	 */
	legacyDocumentPrefix?: string
	/**
	 * The embedder that writes the vectors, `<provider>:<model id>`. Stored on the metadata point as
	 * `embedding_model`: vectors of two models must not be mixed even at the same dimension, so a
	 * collection written by another model is rebuilt. An index without the marker counts as this
	 * model's; the next marker write records it.
	 */
	embeddingModel: string
}

/** Sent with every Qdrant request; nothing on the Qdrant side depends on the value. */
const QDRANT_USER_AGENT = "Tumble-Code"

const DEFAULT_QDRANT_URL = "http://localhost:6333"

/** How the Qdrant client is told where the server is. */
type QdrantConnection =
	| { host: string; https: boolean; port: number; prefix: string | undefined }
	/** Last resort for input that is not a URL even after adding http:// (for example "foo bar"). */
	| { url: string }

/**
 * Turns the Qdrant URL the user typed into the URL shown in messages and the client connection.
 *
 * - Empty or missing: `http://localhost:6333`.
 * - No scheme, that is no `://` (`qdrant.example.com`, `localhost:6333`, `[::1]:6333`, `httpbin.org:8080`):
 *   `http://` is added.
 * - A parsable URL is kept as typed (trimmed). The connection always names the port: the explicit one, else
 *   443 for https and 80 for anything else, so the client never falls back to its own default (6333). A path
 *   becomes the prefix without trailing slashes; query and fragment are ignored.
 */
export function normalizeQdrantUrl(input: string | undefined): { url: string; connection: QdrantConnection } {
	const url = resolveQdrantUrl(input)
	let parsed: URL
	try {
		parsed = new URL(url)
	} catch {
		return { url, connection: { url } }
	}
	const https = parsed.protocol === "https:"
	return {
		url,
		connection: {
			host: parsed.hostname,
			https,
			port: parsed.port ? Number(parsed.port) : https ? 443 : 80,
			prefix: parsed.pathname === "/" ? undefined : parsed.pathname.replace(/\/+$/, ""),
		},
	}
}

function resolveQdrantUrl(input: string | undefined): string {
	const trimmed = input?.trim()
	if (!trimmed) {
		return DEFAULT_QDRANT_URL
	}
	// A bare host name or host:port has no scheme. Testing for a colon alone read `httpbin.org:8080` as a URL
	// with the scheme `httpbin:` and no host.
	return trimmed.includes("://") ? trimmed : `http://${trimmed}`
}

/**
 * Qdrant implementation of the vector store interface
 */
export class QdrantVectorStore implements IVectorStore {
	private readonly vectorSize!: number
	private readonly DISTANCE_METRIC = "Cosine"

	private client: QdrantClient
	private readonly collectionName: string
	private readonly qdrantUrl: string
	private readonly workspacePath: string
	private readonly documentPrefix: string
	private readonly legacyDocumentPrefix: string
	private readonly embeddingModel: string

	/**
	 * Creates a new Qdrant vector store
	 * @param workspacePath Path to the workspace
	 * @param url Optional URL to the Qdrant server
	 */
	constructor(
		workspacePath: string,
		url: string,
		vectorSize: number,
		apiKey: string | undefined,
		options: QdrantVectorStoreOptions,
	) {
		this.documentPrefix = options.documentPrefix
		this.legacyDocumentPrefix = options.legacyDocumentPrefix ?? ""
		this.embeddingModel = options.embeddingModel

		const { url: resolvedUrl, connection } = normalizeQdrantUrl(url)
		this.qdrantUrl = resolvedUrl
		this.workspacePath = workspacePath
		this.client = new QdrantClient({ ...connection, apiKey, headers: { "User-Agent": QDRANT_USER_AGENT } })

		// Generate collection name from workspace path
		const hash = createHash("sha256").update(workspacePath).digest("hex")
		this.vectorSize = vectorSize
		this.collectionName = `ws-${hash.substring(0, 16)}`
	}

	private async getCollectionInfo(): Promise<Schemas["CollectionInfo"] | null> {
		try {
			const collectionInfo = await this.client.getCollection(this.collectionName)
			return collectionInfo
		} catch (error: unknown) {
			const status =
				(error as { status?: unknown } | null)?.status ??
				(error as { response?: { status?: unknown } } | null)?.response?.status ??
				(error as { statusCode?: unknown } | null)?.statusCode
			const message = describeQdrantError(error).toLowerCase()
			if (status === 404 || (status === undefined && message.includes("not found"))) {
				return null
			}
			if (error instanceof Error) {
				logger.warn(
					`[QdrantVectorStore] Failed to get collection info for "${this.collectionName}":`,
					describeQdrantError(error),
				)
			}
			throw error
		}
	}

	/**
	 * Initializes the vector store
	 * @returns Promise resolving to boolean indicating if a new collection was created
	 */
	async initialize(): Promise<boolean> {
		let created = false
		try {
			const collectionInfo = await this.getCollectionInfo()

			if (collectionInfo === null) {
				// Collection info not retrieved (assume not found or inaccessible), create it
				await this.client.createCollection(this.collectionName, {
					vectors: {
						size: this.vectorSize,
						distance: this.DISTANCE_METRIC,
						on_disk: true,
					},
					hnsw_config: {
						m: 64,
						ef_construct: 512,
						on_disk: true,
					},
				})
				created = true
			} else {
				// Collection exists, check vector size
				const vectorsConfig = collectionInfo.config?.params?.vectors
				let existingVectorSize: number

				if (typeof vectorsConfig === "number") {
					existingVectorSize = vectorsConfig
				} else if (
					vectorsConfig &&
					typeof vectorsConfig === "object" &&
					"size" in vectorsConfig &&
					typeof vectorsConfig.size === "number"
				) {
					existingVectorSize = vectorsConfig.size
				} else {
					existingVectorSize = 0 // Fallback for unknown configuration
				}

				if (existingVectorSize === this.vectorSize) {
					// Right size; rebuild only if another model or a different input made its vectors
					created = await this._recreateCollectionIfEmbeddingChanged(collectionInfo)
				} else {
					// Exists but wrong vector size, recreate with enhanced error handling
					created = await this._recreateCollectionWithNewDimension(existingVectorSize)
				}
			}

			// Create payload indexes
			await this._createPayloadIndexes()
			return created
		} catch (error: any) {
			const errorMessage = describeQdrantError(error) || error
			logger.error(
				`[QdrantVectorStore] Failed to initialize Qdrant collection "${this.collectionName}":`,
				errorMessage,
			)

			// If this is already a vector dimension mismatch error (identified by cause), re-throw it as-is
			if (error instanceof Error && error.cause !== undefined) {
				throw error
			}

			// Otherwise, provide a more user-friendly error message that includes the original error
			throw new Error(
				t("embeddings:vectorStore.qdrantConnectionFailed", { qdrantUrl: this.qdrantUrl, errorMessage }),
			)
		}
	}

	/**
	 * Reads which model and document prefix the stored code chunks were embedded with (the
	 * `embedding_model` and `document_prefix` of the metadata point; an index without them is
	 * legacy) and rebuilds the collection when either differs from what indexing uses now. A rebuilt
	 * collection is reported as created, so the orchestrator clears the file hash cache and runs a
	 * full scan.
	 * @returns Whether the collection was recreated
	 */
	private async _recreateCollectionIfEmbeddingChanged(collectionInfo: Schemas["CollectionInfo"]): Promise<boolean> {
		if ((collectionInfo.points_count ?? 0) === 0) {
			return false
		}

		let storedModel: string
		let storedPrefix: string
		try {
			const metadataId = uuidv5("__indexing_metadata__", QDRANT_CODE_BLOCK_NAMESPACE)
			const [metadataPoint] = await this.client.retrieve(this.collectionName, { ids: [metadataId] })
			const recordedModel = metadataPoint?.payload?.embedding_model
			const recordedPrefix = metadataPoint?.payload?.document_prefix
			storedModel = typeof recordedModel === "string" ? recordedModel : this.embeddingModel
			storedPrefix = typeof recordedPrefix === "string" ? recordedPrefix : this.legacyDocumentPrefix
		} catch (error) {
			// Not knowing is no reason to throw away an index; keep it.
			logger.warn(
				`[QdrantVectorStore] Could not read the embedding marker of ${this.collectionName}, keeping the collection:`,
				describeQdrantError(error),
			)
			return false
		}

		if (storedModel === this.embeddingModel && storedPrefix === this.documentPrefix) {
			return false
		}

		logger.warn(
			`[QdrantVectorStore] Collection ${this.collectionName} was embedded by ${storedModel} with document prefix ${JSON.stringify(storedPrefix)}, indexing now uses ${this.embeddingModel} with ${JSON.stringify(this.documentPrefix)}. Recreating the collection for a full reindex.`,
		)
		// Same size, so the dimension helper just deletes and recreates it (with its error handling).
		return this._recreateCollectionWithNewDimension(this.vectorSize)
	}

	/**
	 * Recreates the collection with a new vector dimension, handling failures gracefully.
	 * @param existingVectorSize The current vector size of the existing collection
	 * @returns Promise resolving to boolean indicating if a new collection was created
	 */
	private async _recreateCollectionWithNewDimension(existingVectorSize: number): Promise<boolean> {
		logger.warn(
			`[QdrantVectorStore] Collection ${this.collectionName} exists with vector size ${existingVectorSize}, but expected ${this.vectorSize}. Recreating collection.`,
		)

		let deletionSucceeded = false
		let recreationAttempted = false

		try {
			// Step 1: Attempt to delete the existing collection
			logger.info(`[QdrantVectorStore] Deleting existing collection ${this.collectionName}...`)
			await this.client.deleteCollection(this.collectionName)
			deletionSucceeded = true
			logger.info(`[QdrantVectorStore] Successfully deleted collection ${this.collectionName}`)

			// Step 2: Wait a brief moment to ensure deletion is processed
			await new Promise((resolve) => setTimeout(resolve, 100))

			// Step 3: Verify the collection is actually deleted
			const verificationInfo = await this.getCollectionInfo()
			if (verificationInfo !== null) {
				throw new Error("Collection still exists after deletion attempt")
			}

			// Step 4: Create the new collection with correct dimensions
			logger.info(
				`[QdrantVectorStore] Creating new collection ${this.collectionName} with vector size ${this.vectorSize}...`,
			)
			recreationAttempted = true
			await this.client.createCollection(this.collectionName, {
				vectors: {
					size: this.vectorSize,
					distance: this.DISTANCE_METRIC,
					on_disk: true,
				},
				hnsw_config: {
					m: 64,
					ef_construct: 512,
					on_disk: true,
				},
			})
			logger.info(`[QdrantVectorStore] Successfully created new collection ${this.collectionName}`)
			return true
		} catch (recreationError) {
			const errorMessage = describeQdrantError(recreationError)

			// Provide detailed error context based on what stage failed
			let contextualErrorMessage: string
			if (!deletionSucceeded) {
				contextualErrorMessage = `Failed to delete existing collection with vector size ${existingVectorSize}. ${errorMessage}`
			} else if (!recreationAttempted) {
				contextualErrorMessage = `Deleted existing collection but failed verification step. ${errorMessage}`
			} else {
				contextualErrorMessage = `Deleted existing collection but failed to create new collection with vector size ${this.vectorSize}. ${errorMessage}`
			}

			logger.error(
				`[QdrantVectorStore] CRITICAL: Failed to recreate collection ${this.collectionName} for dimension change (${existingVectorSize} -> ${this.vectorSize}). ${contextualErrorMessage}`,
			)

			// Create a comprehensive error message for the user
			const dimensionMismatchError = new Error(
				t("embeddings:vectorStore.vectorDimensionMismatch", {
					errorMessage: contextualErrorMessage,
				}),
			)

			// Preserve the original error context
			dimensionMismatchError.cause = recreationError
			throw dimensionMismatchError
		}
	}

	/**
	 * Creates payload indexes for the collection, handling errors gracefully.
	 */
	private async _createPayloadIndexes(): Promise<void> {
		// Create index for the 'type' field to enable metadata filtering
		try {
			await this.client.createPayloadIndex(this.collectionName, {
				field_name: "type",
				field_schema: "keyword",
			})
		} catch (indexError: any) {
			// Qdrant reports "Index already exists" in the response body, not in the status text.
			const errorMessage = describeQdrantError(indexError).toLowerCase()
			if (!errorMessage.includes("already exists")) {
				logger.warn(
					`[QdrantVectorStore] Could not create payload index for type on ${this.collectionName}. Details:`,
					describeQdrantError(indexError) || indexError,
				)
			}
		}

		// Create indexes for pathSegments fields
		for (let i = 0; i <= 4; i++) {
			try {
				await this.client.createPayloadIndex(this.collectionName, {
					field_name: `pathSegments.${i}`,
					field_schema: "keyword",
				})
			} catch (indexError: any) {
				const errorMessage = describeQdrantError(indexError).toLowerCase()
				if (!errorMessage.includes("already exists")) {
					logger.warn(
						`[QdrantVectorStore] Could not create payload index for pathSegments.${i} on ${this.collectionName}. Details:`,
						describeQdrantError(indexError) || indexError,
					)
				}
			}
		}
	}

	/**
	 * Upserts points into the vector store
	 * @param points Array of points to upsert
	 */
	async upsertPoints(
		points: Array<{
			id: string
			vector: number[]
			payload: Record<string, any>
		}>,
	): Promise<void> {
		try {
			const processedPoints = points.map((point) => {
				if (point.payload?.filePath) {
					const segments = point.payload.filePath.split(path.sep).filter(Boolean)
					const pathSegments = segments.reduce(
						(acc: Record<string, string>, segment: string, index: number) => {
							acc[index.toString()] = segment
							return acc
						},
						{},
					)
					return {
						...point,
						payload: {
							...point.payload,
							pathSegments,
						},
					}
				}
				return point
			})

			await this.client.upsert(this.collectionName, {
				points: processedPoints,
				wait: true,
			})
		} catch (error) {
			logger.error("Failed to upsert points:", describeQdrantError(error), error)
			throw withQdrantDetail(error)
		}
	}

	/**
	 * Checks if a payload is valid
	 * @param payload Payload to check
	 * @returns Boolean indicating if the payload is valid
	 */
	private isPayloadValid(payload: Record<string, unknown> | null | undefined): payload is Payload {
		if (!payload) {
			return false
		}
		const validKeys = ["filePath", "codeChunk", "startLine", "endLine"]
		const hasValidKeys = validKeys.every((key) => key in payload)
		return hasValidKeys
	}

	/**
	 * Searches for similar vectors
	 * @param queryVector Vector to search for
	 * @param directoryPrefix Optional directory prefix to filter results
	 * @param minScore Optional minimum score threshold
	 * @param maxResults Optional maximum number of results to return
	 * @returns Promise resolving to search results
	 */
	async search(
		queryVector: number[],
		directoryPrefix?: string,
		minScore?: number,
		maxResults?: number,
	): Promise<VectorStoreSearchResult[]> {
		try {
			let filter:
				| {
						must: Array<{ key: string; match: { value: string } }>
						must_not?: Array<{ key: string; match: { value: string } }>
				  }
				| undefined = undefined

			if (directoryPrefix) {
				// Check if the path represents current directory
				const normalizedPrefix = path.posix.normalize(directoryPrefix.replace(/\\/g, "/"))
				// Note: path.posix.normalize("") returns ".", and normalize("./") returns "./"
				if (normalizedPrefix === "." || normalizedPrefix === "./") {
					// Don't create a filter - search entire workspace
					filter = undefined
				} else {
					// Remove leading "./" from paths like "./src" to normalize them
					const cleanedPrefix = path.posix.normalize(
						normalizedPrefix.startsWith("./") ? normalizedPrefix.slice(2) : normalizedPrefix,
					)
					const segments = cleanedPrefix.split("/").filter(Boolean)
					if (segments.length > 0) {
						filter = {
							must: segments.map((segment, index) => ({
								key: `pathSegments.${index}`,
								match: { value: segment },
							})),
						}
					}
				}
			}

			// Always exclude metadata points at query-time to avoid wasting top-k
			const metadataExclusion = {
				must_not: [{ key: "type", match: { value: "metadata" } }],
			}

			const mergedFilter = filter
				? { ...filter, must_not: [...(filter.must_not || []), ...metadataExclusion.must_not] }
				: metadataExclusion

			const searchRequest = {
				query: queryVector,
				filter: mergedFilter,
				score_threshold: minScore ?? DEFAULT_SEARCH_MIN_SCORE,
				limit: maxResults ?? DEFAULT_MAX_SEARCH_RESULTS,
				params: {
					hnsw_ef: 128,
					exact: false,
				},
				with_payload: {
					include: ["filePath", "codeChunk", "startLine", "endLine", "pathSegments"],
				},
			}

			const operationResult = await this.client.query(this.collectionName, searchRequest)
			const filteredPoints = operationResult.points.filter((p) => this.isPayloadValid(p.payload))

			return filteredPoints as VectorStoreSearchResult[]
		} catch (error) {
			logger.error("Failed to search points:", describeQdrantError(error), error)
			throw withQdrantDetail(error)
		}
	}

	/**
	 * Deletes points by file path
	 * @param filePath Path of the file to delete points for
	 */
	async deletePointsByFilePath(filePath: string): Promise<void> {
		return this.deletePointsByMultipleFilePaths([filePath])
	}

	async deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void> {
		if (filePaths.length === 0) {
			return
		}

		try {
			// First check if the collection exists
			const collectionExists = await this.collectionExists()
			if (!collectionExists) {
				logger.warn(
					`[QdrantVectorStore] Skipping deletion - collection "${this.collectionName}" does not exist`,
				)
				return
			}

			const workspaceRoot = this.workspacePath

			// Build filters using pathSegments to match the indexed fields
			const filters = filePaths.flatMap((filePath) => {
				// IMPORTANT: Use the relative path to match what's stored in upsertPoints
				// upsertPoints stores the relative filePath, not the absolute path
				const relativePath = path.isAbsolute(filePath) ? path.relative(workspaceRoot, filePath) : filePath

				// Normalize the relative path
				const normalizedRelativePath = path.normalize(relativePath)

				// Split the path into segments like we do in upsertPoints
				const segments = normalizedRelativePath.split(path.sep).filter((segment) => segment && segment !== ".")
				if (segments.length === 0) {
					return []
				}

				// Create a filter that matches all segments and the exact relative path
				const mustConditions = [
					...segments.map((segment, index) => ({
						key: `pathSegments.${index}`,
						match: { value: segment },
					})),
					{
						key: "filePath",
						match: { value: normalizedRelativePath },
					},
				]

				return [{ must: mustConditions }]
			})

			if (filters.length === 0) {
				return
			}

			// Use 'should' to match any of the file paths (OR condition)
			const filter = filters.length === 1 ? filters[0] : { should: filters }

			await this.client.delete(this.collectionName, {
				filter,
				wait: true,
			})
		} catch (error: any) {
			// Extract more detailed error information
			const errorMessage = describeQdrantError(error)
			const errorStatus = error?.status || error?.response?.status || error?.statusCode
			const errorDetails = error?.response?.data || error?.data || ""

			logger.error(`[QdrantVectorStore] Failed to delete points by file paths:`, {
				error: errorMessage,
				status: errorStatus,
				details: errorDetails,
				collection: this.collectionName,
				fileCount: filePaths.length,
				// Include first few file paths for debugging (avoid logging too many)
				samplePaths: filePaths.slice(0, 3),
			})

			// Callers must learn about the failure: the file watcher and the scanner skip the
			// upsert and keep the file hash when the old points could not be removed, otherwise
			// stale points of deleted or changed files stay in the index for good.
			throw withQdrantDetail(error)
		}
	}

	/**
	 * Deletes the entire collection.
	 */
	async deleteCollection(): Promise<void> {
		try {
			// Check if collection exists before attempting deletion to avoid errors
			if (await this.collectionExists()) {
				await this.client.deleteCollection(this.collectionName)
			}
		} catch (error) {
			logger.error(
				`[QdrantVectorStore] Failed to delete collection ${this.collectionName}:`,
				describeQdrantError(error),
				error,
			)
			throw withQdrantDetail(error) // Re-throw to allow calling code to handle it
		}
	}

	/**
	 * Clears all points from the collection
	 */
	async clearCollection(): Promise<void> {
		try {
			await this.client.delete(this.collectionName, {
				filter: {
					must: [],
				},
				wait: true,
			})
		} catch (error) {
			logger.error("Failed to clear collection:", describeQdrantError(error), error)
			throw withQdrantDetail(error)
		}
	}

	/**
	 * Checks if the collection exists
	 * @returns Promise resolving to boolean indicating if the collection exists
	 */
	async collectionExists(): Promise<boolean> {
		const collectionInfo = await this.getCollectionInfo()
		return collectionInfo !== null
	}

	/**
	 * Checks if the collection exists and has indexed points
	 * @returns Promise resolving to boolean indicating if the collection exists and has points
	 */
	async hasIndexedData(): Promise<boolean> {
		try {
			const collectionInfo = await this.getCollectionInfo()
			if (!collectionInfo) {
				return false
			}
			// Check if the collection has any points indexed
			const pointsCount = collectionInfo.points_count ?? 0
			if (pointsCount === 0) {
				return false
			}

			// Check if the indexing completion marker exists
			// Use a deterministic UUID generated from a constant string
			const metadataId = uuidv5("__indexing_metadata__", QDRANT_CODE_BLOCK_NAMESPACE)
			const metadataPoints = await this.client.retrieve(this.collectionName, {
				ids: [metadataId],
			})

			// If marker exists, use it to determine completion status
			if (metadataPoints.length > 0) {
				return metadataPoints[0].payload?.indexing_complete === true
			}

			// Backward compatibility: No marker exists (old index or pre-marker version)
			// Fall back to old logic - assume complete if collection has points
			logger.debug(
				"[QdrantVectorStore] No indexing metadata marker found. Using backward compatibility mode (checking points_count > 0).",
			)
			return pointsCount > 0
		} catch (error) {
			logger.warn("[QdrantVectorStore] Failed to check if collection has data:", error)
			return false
		}
	}

	/**
	 * Marks the indexing process as complete by storing metadata
	 * Should be called after a successful full workspace scan or incremental scan
	 */
	async markIndexingComplete(): Promise<void> {
		await this.writeIndexingMarker(true)
	}

	/**
	 * Marks the indexing process as incomplete by storing metadata
	 * Should be called at the start of indexing to indicate work in progress
	 */
	async markIndexingIncomplete(): Promise<void> {
		await this.writeIndexingMarker(false)
	}

	/**
	 * Upserts the indexing metadata point: one point with a deterministic id (uuidv5 of a constant
	 * string), so the latest marker always replaces the previous one. A finished marker records
	 * `completed_at`, an in-progress one `started_at`.
	 */
	private async writeIndexingMarker(complete: boolean): Promise<void> {
		const state = complete ? "complete" : "incomplete"
		try {
			const metadataId = uuidv5("__indexing_metadata__", QDRANT_CODE_BLOCK_NAMESPACE)

			await this.client.upsert(this.collectionName, {
				points: [
					{
						id: metadataId,
						vector: new Array(this.vectorSize).fill(0),
						payload: {
							type: "metadata",
							indexing_complete: complete,
							embedding_model: this.embeddingModel,
							document_prefix: this.documentPrefix,
							[complete ? "completed_at" : "started_at"]: Date.now(),
						},
					},
				],
				wait: true,
			})
			logger.debug(
				complete
					? "[QdrantVectorStore] Marked indexing as complete"
					: "[QdrantVectorStore] Marked indexing as incomplete (in progress)",
			)
		} catch (error) {
			logger.error(`[QdrantVectorStore] Failed to mark indexing as ${state}:`, describeQdrantError(error), error)
			throw withQdrantDetail(error)
		}
	}
}
