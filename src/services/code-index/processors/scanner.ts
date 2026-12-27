import { listFiles } from "../../glob/list-files"
import { Ignore } from "ignore"
import { RooIgnoreController } from "../../../core/ignore/RooIgnoreController"
import { stat } from "fs/promises"
import * as path from "path"
import { generateRelativeFilePath } from "../shared/get-relative-path"
import { getWorkspacePathForContext } from "../../../utils/path"
import { scannerExtensions } from "../shared/supported-extensions"
import * as vscode from "vscode"
import { CodeBlock, ICodeParser, IEmbedder, IVectorStore, IDirectoryScanner } from "../interfaces"
import { createHash } from "crypto"
import pLimit from "p-limit"
import { Mutex } from "async-mutex"
import { CacheManager } from "../cache-manager"
import { t } from "../../../i18n"
import {
	MAX_FILE_SIZE_BYTES,
	MAX_LIST_FILES_LIMIT_CODE_INDEX,
	MAX_BATCH_RETRIES,
	INITIAL_RETRY_DELAY_MS,
	PARSING_CONCURRENCY,
	BATCH_PROCESSING_CONCURRENCY,
	MAX_PENDING_BATCHES,
} from "../constants"
import { isPathInIgnoredDirectory } from "../../glob/ignore-utils"
import { TelemetryService } from "@tumble-code/telemetry"
import { TelemetryEventName } from "@tumble-code/types"
import { backoffDelayMsNoJitter } from "@tumble-code/core"
import { sanitizeErrorMessage } from "../shared/validation-helpers"
import { embeddingBatchSize } from "../shared/embedding-batch-size"
import { reportEmbeddingUsage } from "../embedding-usage"
import { logger } from "../../../utils/logging"
import { buildCodeBlockPoints } from "./point-utils"

export const MAX_CONSECUTIVE_EMBEDDING_FAILURES = 3

/** The batch accumulators and in-flight batches of one scan, guarded by the scan's mutex. */
interface BatchState {
	blocks: CodeBlock[]
	texts: string[]
	fileInfos: { filePath: string; fileHash: string; isNew: boolean }[]
	pendingCount: number
	active: Set<Promise<void>>
	consecutiveEmbeddingFailures: number
	circuitBreakerOpen: boolean
}

/** Mutable counters and seen-file set updated during one directory scan. */
interface ScanProgress {
	processedFiles: Set<string>
	processedCount: number
	skippedCount: number
	totalBlockCount: number
}

/** Shared state and callbacks passed across one directory scan's file processors. */
interface ScanContext {
	scanWorkspace: string
	batchSegmentThreshold: number
	batches: BatchState
	progress: ScanProgress
	batchLimiter: ReturnType<typeof pLimit>
	mutex: Mutex
	onError?: (error: Error) => void
	onBlocksIndexed?: (indexedCount: number) => void
	onFileParsed?: (fileBlockCount: number) => void
	signal?: AbortSignal
}

export class DirectoryScanner implements IDirectoryScanner {
	/** Test-only override; production reads the live setting on every scan. */
	private readonly batchSegmentThreshold?: number

	constructor(
		private readonly embedder: IEmbedder,
		private readonly qdrantClient: IVectorStore,
		private readonly codeParser: ICodeParser,
		private readonly cacheManager: CacheManager,
		private readonly ignoreInstance: Ignore,
		batchSegmentThreshold?: number,
	) {
		this.batchSegmentThreshold = batchSegmentThreshold
	}

	/**
	 * Recursively scans a directory for code blocks in supported files.
	 * @param directoryPath The directory to scan
	 * @param rooIgnoreController Optional RooIgnoreController instance for filtering
	 * @param context VS Code ExtensionContext for cache storage
	 * @param onError Optional error handler callback
	 * @returns Promise<{codeBlocks: CodeBlock[], stats: {processed: number, skipped: number}}> Array of parsed code blocks and processing stats
	 */
	public async scanDirectory(
		directory: string,
		onError?: (error: Error) => void,
		onBlocksIndexed?: (indexedCount: number) => void,
		onFileParsed?: (fileBlockCount: number) => void,
		signal?: AbortSignal,
	): Promise<{ stats: { processed: number; skipped: number }; totalBlockCount: number }> {
		const directoryPath = directory
		// Capture workspace context at scan start
		const scanWorkspace = getWorkspacePathForContext(directoryPath)
		const supportedPaths = await this.collectSupportedFiles(directoryPath, scanWorkspace)

		// Read the configurable batch size per pass so mid-session settings changes apply
		const batchSegmentThreshold = this.batchSegmentThreshold ?? embeddingBatchSize()

		// Initialize parallel processing tools
		const parseLimiter = pLimit(PARSING_CONCURRENCY) // Concurrency for file parsing
		const batchLimiter = pLimit(BATCH_PROCESSING_CONCURRENCY) // Concurrency for batch processing
		const mutex = new Mutex()

		// Shared batch accumulators and in-flight batches (protected by mutex)
		const batches: BatchState = {
			blocks: [],
			texts: [],
			fileInfos: [],
			pendingCount: 0,
			active: new Set<Promise<void>>(),
			consecutiveEmbeddingFailures: 0,
			circuitBreakerOpen: false,
		}

		const progress: ScanProgress = {
			processedFiles: new Set<string>(),
			processedCount: 0,
			skippedCount: 0,
			totalBlockCount: 0,
		}

		const scanContext: ScanContext = {
			scanWorkspace,
			batchSegmentThreshold,
			batches,
			progress,
			batchLimiter,
			mutex,
			onError,
			onBlocksIndexed,
			onFileParsed,
			signal,
		}

		// Process all files in parallel with concurrency control
		const parsePromises = supportedPaths.map((filePath) =>
			parseLimiter(() => this.processScannedFile(filePath, scanContext)),
		)

		// Wait for all parsing to complete
		await Promise.all(parsePromises)

		// Check abort signal before processing remaining batch
		if (signal?.aborted) {
			return this.scanResult(progress.processedCount, progress.skippedCount, progress.totalBlockCount)
		}

		if (batches.circuitBreakerOpen) {
			await Promise.all(batches.active)
			return this.scanResult(progress.processedCount, progress.skippedCount, progress.totalBlockCount)
		}

		// Process any remaining items in batch
		if (batches.blocks.length > 0) {
			const release = await mutex.acquire()
			try {
				if (!batches.circuitBreakerOpen) {
					this.dispatchBatch(batches, batchLimiter, scanWorkspace, onError, onBlocksIndexed, signal)
				}
			} finally {
				release()
			}
		}

		// Wait for all batch processing to complete
		await Promise.all(batches.active)

		// Check abort signal or circuit breaker before handling deleted files
		if (signal?.aborted || batches.circuitBreakerOpen) {
			return this.scanResult(progress.processedCount, progress.skippedCount, progress.totalBlockCount)
		}

		// Handle deleted files
		await this.deleteRemovedFiles(progress.processedFiles, scanWorkspace, onError)

		return this.scanResult(progress.processedCount, progress.skippedCount, progress.totalBlockCount)
	}

	/**
	 * Lists all files in `directoryPath` and filters them by `.gitignore`, `.rooignore`,
	 * excluded directories, supported extensions, and the configured ignore instance.
	 */
	private async collectSupportedFiles(directoryPath: string, scanWorkspace: string): Promise<string[]> {
		// Get all files recursively (handles .gitignore automatically)
		const [allPaths, _] = await listFiles(directoryPath, true, MAX_LIST_FILES_LIMIT_CODE_INDEX)

		// Filter out directories (marked with trailing '/')
		const filePaths = allPaths.filter((p) => !p.endsWith("/"))

		// Filter paths using .rooignore. The controller is only needed for this filtering, and it
		// owns a FileSystemWatcher on .rooignore, so it is disposed right away.
		const ignoreController = new RooIgnoreController(directoryPath)
		let allowedPaths: string[]
		try {
			await ignoreController.initialize()
			allowedPaths = ignoreController.filterPaths(filePaths)
		} finally {
			ignoreController.dispose()
		}

		// Filter by supported extensions, ignore patterns, and excluded directories
		return allowedPaths.filter((filePath) => {
			const ext = path.extname(filePath).toLowerCase()
			const relativeFilePath = generateRelativeFilePath(filePath, scanWorkspace)

			// Check if file is in an ignored directory using the shared helper
			// Use relative path to avoid matching parent directories outside the workspace
			if (isPathInIgnoredDirectory(relativeFilePath)) {
				return false
			}

			return scannerExtensions.includes(ext) && !this.ignoreInstance.ignores(relativeFilePath)
		})
	}

	/**
	 * Reads, hashes, parses, and queues a single file's blocks for batched embedding.
	 */
	private async processScannedFile(filePath: string, ctx: ScanContext): Promise<void> {
		const {
			scanWorkspace,
			batchSegmentThreshold,
			batches,
			progress,
			batchLimiter,
			mutex,
			onError,
			onBlocksIndexed,
			onFileParsed,
			signal,
		} = ctx

		// Check abort signal or circuit breaker before processing each file
		if (signal?.aborted || batches.circuitBreakerOpen) return

		try {
			// Check file size
			const stats = await stat(filePath)
			if (stats.size > MAX_FILE_SIZE_BYTES) {
				progress.skippedCount++ // Skip large files
				return
			}

			// Read file content
			const content = await vscode.workspace.fs
				.readFile(vscode.Uri.file(filePath))
				.then((buffer) => Buffer.from(buffer).toString("utf-8"))

			// Calculate current hash
			const currentFileHash = createHash("sha256").update(content).digest("hex")
			progress.processedFiles.add(filePath)

			// Check against cache
			const cachedFileHash = this.cacheManager.getHash(filePath)
			const isNewFile = !cachedFileHash
			if (cachedFileHash === currentFileHash) {
				// File is unchanged
				progress.skippedCount++
				return
			}

			// File is new or changed - parse it using the injected parser function
			const blocks = await this.codeParser.parseFile(filePath, { content, fileHash: currentFileHash })
			const fileBlockCount = blocks.length
			onFileParsed?.(fileBlockCount)
			progress.processedCount++

			// Process embeddings if configured
			if (this.embedder && this.qdrantClient && blocks.length > 0) {
				// Add to batch accumulators
				let addedBlocksFromFile = false
				for (const block of blocks) {
					const trimmedContent = block.content.trim()
					if (trimmedContent) {
						const release = await mutex.acquire()
						try {
							// Check abort signal before dispatching batch
							if (signal?.aborted) {
								throw new DOMException("Indexing aborted", "AbortError")
							}
							if (batches.circuitBreakerOpen) {
								addedBlocksFromFile = false
								break
							}

							batches.blocks.push(block)
							batches.texts.push(trimmedContent)
							addedBlocksFromFile = true

							if (batches.blocks.length >= batchSegmentThreshold) {
								// Wait if we've reached the maximum pending batches
								while (batches.pendingCount >= MAX_PENDING_BATCHES) {
									if (signal?.aborted) {
										throw new DOMException("Indexing aborted", "AbortError")
									}
									if (batches.circuitBreakerOpen) {
										addedBlocksFromFile = false
										break
									}
									await Promise.race(batches.active)
								}

								if (batches.circuitBreakerOpen) {
									addedBlocksFromFile = false
									break
								}

								this.dispatchBatch(
									batches,
									batchLimiter,
									scanWorkspace,
									onError,
									onBlocksIndexed,
									signal,
								)
							}
						} finally {
							release()
						}
					}
				}

				// Add file info once per file (outside the block loop)
				if (addedBlocksFromFile) {
					const release = await mutex.acquire()
					try {
						if (!batches.circuitBreakerOpen) {
							progress.totalBlockCount += fileBlockCount
							batches.fileInfos.push({
								filePath,
								fileHash: currentFileHash,
								isNew: isNewFile,
							})
						}
					} finally {
						release()
					}
				}
			} else if (!batches.circuitBreakerOpen) {
				// Only update hash if not being processed in a batch
				await this.cacheManager.updateHash(filePath, currentFileHash)
			}
		} catch (error) {
			// Re-throw AbortError — it's not a file processing error, just a user-initiated stop
			if (error instanceof DOMException && error.name === "AbortError") {
				throw error
			}
			logger.error(`Error processing file ${filePath} in workspace ${scanWorkspace}:`, error)
			TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
				error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
				stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
				location: "scanDirectory:processFile",
			})
			if (onError) {
				onError(
					error instanceof Error
						? new Error(`${error.message} (Workspace: ${scanWorkspace}, File: ${filePath})`)
						: new Error(
								t("embeddings:scanner.unknownErrorProcessingFile", { filePath }) +
									` (Workspace: ${scanWorkspace})`,
							),
				)
			}
		}
	}

	/**
	 * Deletes Qdrant points and cache hashes for files previously indexed that were not
	 * seen in the current scan. Errors are logged and reported without stopping cleanup.
	 */
	private async deleteRemovedFiles(
		processedFiles: Set<string>,
		scanWorkspace: string,
		onError?: (error: Error) => void,
	): Promise<void> {
		const oldHashes = this.cacheManager.getAllHashes()
		for (const cachedFilePath of Object.keys(oldHashes)) {
			if (!processedFiles.has(cachedFilePath)) {
				// File was deleted or is no longer supported/indexed
				if (this.qdrantClient) {
					try {
						await this.qdrantClient.deletePointsByFilePath(cachedFilePath)
						await this.cacheManager.deleteHash(cachedFilePath)
					} catch (error: any) {
						const errorStatus = error?.status || error?.response?.status || error?.statusCode
						const errorMessage = error instanceof Error ? error.message : String(error)

						logger.error(
							`[DirectoryScanner] Failed to delete points for ${cachedFilePath} in workspace ${scanWorkspace}:`,
							error,
						)

						TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
							error: sanitizeErrorMessage(errorMessage),
							stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
							location: "scanDirectory:deleteRemovedFiles",
							errorStatus: errorStatus,
						})

						if (onError) {
							// Report error to error handler
							onError(
								error instanceof Error
									? new Error(
											`${error.message} (Workspace: ${scanWorkspace}, File: ${cachedFilePath})`,
										)
									: new Error(
											t("embeddings:scanner.unknownErrorDeletingPoints", {
												filePath: cachedFilePath,
											}) + ` (Workspace: ${scanWorkspace})`,
										),
							)
						}
						// Log error and continue processing instead of re-throwing
						logger.error(`Failed to delete points for removed file: ${cachedFilePath}`, error)
					}
				}
			}
		}
	}

	/**
	 * Swaps the accumulated blocks, texts and file infos out and queues them as one
	 * batch, tracked until it settles. Callers hold the mutex, so the swap is atomic.
	 */
	private dispatchBatch(
		batches: BatchState,
		batchLimiter: ReturnType<typeof pLimit>,
		scanWorkspace: string,
		onError?: (error: Error) => void,
		onBlocksIndexed?: (indexedCount: number) => void,
		signal?: AbortSignal,
	): void {
		if (batches.circuitBreakerOpen || signal?.aborted) {
			batches.blocks = []
			batches.texts = []
			batches.fileInfos = []
			return
		}

		const batchBlocks = batches.blocks
		const batchTexts = batches.texts
		const batchFileInfos = batches.fileInfos
		batches.blocks = []
		batches.texts = []
		batches.fileInfos = []

		batches.pendingCount++

		const batchPromise = batchLimiter(() =>
			this.processBatch(
				batchBlocks,
				batchTexts,
				batchFileInfos,
				scanWorkspace,
				batches,
				onError,
				onBlocksIndexed,
				signal,
			),
		)
		batches.active.add(batchPromise)

		// Clean up completed promises to prevent memory accumulation
		batchPromise.finally(() => {
			batches.active.delete(batchPromise)
			batches.pendingCount--
		})
	}

	/** The scan's result as it stands now; also the partial result of an aborted scan. */
	private scanResult(processedCount: number, skippedCount: number, totalBlockCount: number) {
		return {
			stats: {
				processed: processedCount,
				skipped: skippedCount,
			},
			totalBlockCount,
		}
	}

	private async processBatch(
		batchBlocks: CodeBlock[],
		batchTexts: string[],
		batchFileInfos: { filePath: string; fileHash: string; isNew: boolean }[],
		scanWorkspace: string,
		batches: BatchState,
		onError?: (error: Error) => void,
		onBlocksIndexed?: (indexedCount: number) => void,
		signal?: AbortSignal,
	): Promise<void> {
		if (batchBlocks.length === 0 || batches.circuitBreakerOpen || signal?.aborted) return

		let attempts = 0
		let success = false
		let lastError: Error | null = null

		while (attempts < MAX_BATCH_RETRIES && !success) {
			if (batches.circuitBreakerOpen || signal?.aborted) {
				return
			}
			attempts++
			try {
				// --- Deletion Step ---
				const uniqueFilePaths = [
					...new Set(
						batchFileInfos
							.filter((info) => !info.isNew) // Only modified files (not new)
							.map((info) => info.filePath),
					),
				]
				if (uniqueFilePaths.length > 0) {
					try {
						await this.qdrantClient.deletePointsByMultipleFilePaths(uniqueFilePaths)
					} catch (deleteError: any) {
						const errorStatus =
							deleteError?.status || deleteError?.response?.status || deleteError?.statusCode
						const errorMessage = deleteError instanceof Error ? deleteError.message : String(deleteError)

						logger.error(
							`[DirectoryScanner] Failed to delete points for ${uniqueFilePaths.length} files before upsert in workspace ${scanWorkspace}:`,
							deleteError,
						)

						TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
							error: sanitizeErrorMessage(errorMessage),
							stack:
								deleteError instanceof Error
									? sanitizeErrorMessage(deleteError.stack || "")
									: undefined,
							location: "processBatch:deletePointsByMultipleFilePaths",
							fileCount: uniqueFilePaths.length,
							errorStatus: errorStatus,
						})

						// Re-throw with workspace context
						throw new Error(
							`Failed to delete points for ${uniqueFilePaths.length} files. Workspace: ${scanWorkspace}. ${errorMessage}`,
							{ cause: deleteError },
						)
					}
				}
				// --- End Deletion Step ---

				// Create embeddings for batch
				const embeddingResponse = await this.embedder.createEmbeddings(batchTexts)
				const { embeddings } = embeddingResponse
				reportEmbeddingUsage(this.embedder, embeddingResponse, "index-scan")

				// Prepare points for Qdrant
				const points = buildCodeBlockPoints(batchBlocks, embeddings, scanWorkspace)

				// Upsert points to Qdrant
				await this.qdrantClient.upsertPoints(points)
				onBlocksIndexed?.(batchBlocks.length)

				// Update hashes for successfully processed files in this batch
				for (const fileInfo of batchFileInfos) {
					await this.cacheManager.updateHash(fileInfo.filePath, fileInfo.fileHash)
				}
				batches.consecutiveEmbeddingFailures = 0
				success = true
			} catch (error) {
				if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
					return
				}
				lastError = error as Error
				logger.error(
					`[DirectoryScanner] Error processing batch (attempt ${attempts}) in workspace ${scanWorkspace}:`,
					error,
				)
				TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
					error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
					stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
					location: "processBatch:retry",
					attemptNumber: attempts,
					batchSize: batchBlocks.length,
				})

				if (attempts < MAX_BATCH_RETRIES) {
					if (batches.circuitBreakerOpen || signal?.aborted) {
						return
					}
					const delay = backoffDelayMsNoJitter(attempts - 1, {
						baseMs: INITIAL_RETRY_DELAY_MS,
						capMs: Number.MAX_SAFE_INTEGER,
					})
					await new Promise((resolve) => setTimeout(resolve, delay))
					if (batches.circuitBreakerOpen || signal?.aborted) {
						return
					}
				}
			}
		}

		if (!success && lastError) {
			if (signal?.aborted || batches.circuitBreakerOpen) {
				return
			}

			batches.consecutiveEmbeddingFailures++
			const shouldOpenCircuitBreaker = batches.consecutiveEmbeddingFailures >= MAX_CONSECUTIVE_EMBEDDING_FAILURES
			if (shouldOpenCircuitBreaker) {
				batches.circuitBreakerOpen = true
			}

			logger.error(`[DirectoryScanner] Failed to process batch after ${MAX_BATCH_RETRIES} attempts`)
			if (shouldOpenCircuitBreaker) {
				logger.error(
					`[DirectoryScanner] Opening embedding circuit breaker after ${batches.consecutiveEmbeddingFailures} consecutive batch failures in workspace ${scanWorkspace}`,
				)
				TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
					error: sanitizeErrorMessage(lastError.message || "Unknown error"),
					stack: lastError.stack ? sanitizeErrorMessage(lastError.stack) : undefined,
					location: "processBatch:circuitBreaker",
					consecutiveFailures: batches.consecutiveEmbeddingFailures,
					circuitBreakerOpen: true,
				})
			}
			if (onError) {
				// Preserve the original error message from embedders which now have detailed i18n messages
				const errorMessage = lastError.message || "Unknown error"

				// For other errors, provide context
				onError(
					new Error(
						t("embeddings:scanner.failedToProcessBatchWithError", {
							maxRetries: MAX_BATCH_RETRIES,
							errorMessage,
						}),
					),
				)
			}
		}
	}
}
