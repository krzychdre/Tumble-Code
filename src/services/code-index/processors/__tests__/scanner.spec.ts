// npx vitest services/code-index/processors/__tests__/scanner.spec.ts

import * as vscode from "vscode"

import { DirectoryScanner, MAX_CONSECUTIVE_EMBEDDING_FAILURES } from "../scanner"
import { stat } from "fs/promises"
import { RooIgnoreController } from "../../../../core/ignore/RooIgnoreController"
import { TelemetryService } from "@tumble-code/telemetry"
import { MAX_BATCH_RETRIES } from "../../constants"

// Mock TelemetryService
vi.mock("@tumble-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureEvent: vi.fn(),
		},
	},
}))

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn(),
		writeFile: vi.fn(),
		mkdir: vi.fn(),
		access: vi.fn(),
		rename: vi.fn(),
		constants: {},
	},
	stat: vi.fn(),
}))

// Create a simple mock for vscode since we can't access the real one
vi.mock("vscode", () => ({
	workspace: {
		workspaceFolders: [
			{
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		],
		getWorkspaceFolder: vi.fn().mockReturnValue({
			uri: {
				fsPath: "/mock/workspace",
			},
		}),
		getConfiguration: () => ({
			get: (_key: string, defaultValue: number) => defaultValue,
		}),
		fs: {
			readFile: vi.fn().mockResolvedValue(Buffer.from("test content")),
		},
	},
	Uri: {
		file: vi.fn().mockImplementation((path) => path),
	},
	window: {
		activeTextEditor: {
			document: {
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		},
	},
}))

vi.mock("../../../../core/ignore/RooIgnoreController")
vi.mock("ignore")

// Override the Jest-based mock with a vitest-compatible version
vi.mock("../../../glob/list-files", () => ({
	listFiles: vi.fn(),
}))

describe("DirectoryScanner", () => {
	let scanner: DirectoryScanner
	let mockEmbedder: any
	let mockVectorStore: any
	let mockCodeParser: any
	let mockCacheManager: any
	let mockIgnoreInstance: any
	let mockStats: any

	beforeEach(async () => {
		mockEmbedder = {
			createEmbeddings: vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] }),
			embedderInfo: { name: "mock-embedder", dimensions: 384 },
		}
		mockVectorStore = {
			upsertPoints: vi.fn().mockResolvedValue(undefined),
			deletePointsByFilePath: vi.fn().mockResolvedValue(undefined),
			deletePointsByMultipleFilePaths: vi.fn().mockResolvedValue(undefined),
			initialize: vi.fn().mockResolvedValue(true),
			search: vi.fn().mockResolvedValue([]),
			clearCollection: vi.fn().mockResolvedValue(undefined),
			deleteCollection: vi.fn().mockResolvedValue(undefined),
			collectionExists: vi.fn().mockResolvedValue(true),
		}
		mockCodeParser = {
			parseFile: vi.fn().mockResolvedValue([]),
		}
		mockCacheManager = {
			getHash: vi.fn().mockReturnValue(undefined),
			getAllHashes: vi.fn().mockReturnValue({}),
			updateHash: vi.fn().mockResolvedValue(undefined),
			deleteHash: vi.fn().mockResolvedValue(undefined),
			initialize: vi.fn().mockResolvedValue(undefined),
			clearCacheFile: vi.fn().mockResolvedValue(undefined),
		}
		mockIgnoreInstance = {
			ignores: vi.fn().mockReturnValue(false),
		}

		scanner = new DirectoryScanner(
			mockEmbedder,
			mockVectorStore,
			mockCodeParser,
			mockCacheManager,
			mockIgnoreInstance,
		)

		// Mock default implementations - create proper Stats object
		mockStats = {
			size: 1024,
			isFile: () => true,
			isDirectory: () => false,
			isBlockDevice: () => false,
			isCharacterDevice: () => false,
			isSymbolicLink: () => false,
			isFIFO: () => false,
			isSocket: () => false,
			dev: 0,
			ino: 0,
			mode: 0,
			nlink: 0,
			uid: 0,
			gid: 0,
			rdev: 0,
			blksize: 0,
			blocks: 0,
			atimeMs: 0,
			mtimeMs: 0,
			ctimeMs: 0,
			birthtimeMs: 0,
			atime: new Date(),
			mtime: new Date(),
			ctime: new Date(),
			birthtime: new Date(),
			atimeNs: BigInt(0),
			mtimeNs: BigInt(0),
			ctimeNs: BigInt(0),
			birthtimeNs: BigInt(0),
		}
		vi.mocked(stat).mockResolvedValue(mockStats)

		// Get and mock the listFiles function
		const { listFiles } = await import("../../../glob/list-files")
		vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js"], false])
	})

	describe("RooIgnoreController lifecycle (SVC-10)", () => {
		const spies: Array<{ mockRestore: () => void }> = []

		afterEach(() => {
			spies.splice(0).forEach((spy) => spy.mockRestore())
		})

		it("disposes the RooIgnoreController it creates for the scan", async () => {
			const disposeSpy = vi.spyOn(RooIgnoreController.prototype, "dispose")
			spies.push(disposeSpy)

			await scanner.scanDirectory("/test")

			// Each controller owns a FileSystemWatcher on .rooignore plus 3 listeners.
			expect(disposeSpy).toHaveBeenCalledTimes(1)
		})

		it("disposes the RooIgnoreController even when filtering throws", async () => {
			const disposeSpy = vi.spyOn(RooIgnoreController.prototype, "dispose")
			const filterSpy = vi.spyOn(RooIgnoreController.prototype, "filterPaths").mockImplementation(() => {
				throw new Error("filter failed")
			})
			spies.push(disposeSpy, filterSpy)

			await expect(scanner.scanDirectory("/test")).rejects.toThrow("filter failed")
			expect(disposeSpy).toHaveBeenCalledTimes(1)
		})
	})

	describe("embedding batch size from settings", () => {
		const spies: Array<{ mockRestore: () => void }> = []

		afterEach(() => {
			spies.splice(0).forEach((spy) => spy.mockRestore())
		})

		it("applies a mid-session settings change to the same scanner instance", async () => {
			const get = vi.fn(() => 2)
			const configSpy = vi.spyOn(vscode.workspace, "getConfiguration")
			configSpy.mockReturnValue({ get } as any)
			spies.push(configSpy)

			// beforeEach lists two files; three blocks each reach the embedder in batches
			const blocks = ["one", "two", "three"].map((content, i) => ({
				file_path: "test/file1.js",
				content,
				start_line: i + 1,
				end_line: i + 1,
				identifier: null,
				type: "chunk",
				fileHash: "hash",
				segmentHash: `segment-hash-${i}`,
			}))
			;(mockCodeParser.parseFile as any).mockResolvedValue(blocks)
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => ({
				embeddings: texts.map(() => [0.1, 0.2]),
			}))

			await scanner.scanDirectory("/test")
			const batchSizes = () => mockEmbedder.createEmbeddings.mock.calls.map(([texts]: [string[]]) => texts.length)
			expect(batchSizes()).toEqual([2, 2, 2])

			get.mockReturnValue(3)
			mockEmbedder.createEmbeddings.mockClear()
			await scanner.scanDirectory("/test")
			expect(batchSizes()).toEqual([3, 3])
		})
	})

	describe("scanDirectory", () => {
		it("should skip files larger than MAX_FILE_SIZE_BYTES", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])

			// Create large file mock stats
			const largeFileStats = {
				...mockStats,
				size: 2 * 1024 * 1024, // 2MB > 1MB limit
			}
			vi.mocked(stat).mockResolvedValueOnce(largeFileStats)

			const result = await scanner.scanDirectory("/test")
			expect(result.stats.skipped).toBe(1)
			expect(mockCodeParser.parseFile).not.toHaveBeenCalled()
		})

		it("should parse changed files and return empty codeBlocks array", async () => {
			// Create scanner without embedder to test the non-embedding path
			const scannerNoEmbeddings = new DirectoryScanner(
				null as any, // No embedder
				null as any, // No vector store
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
			)

			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "test content",
					start_line: 1,
					end_line: 5,
					identifier: "test",
					type: "function",
					fileHash: "hash",
					segmentHash: "segment-hash",
				},
			]
			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			const result = await scannerNoEmbeddings.scanDirectory("/test")
			expect(result.stats.processed).toBe(1)
		})

		it("should process embeddings for new/changed files", async () => {
			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "test content",
					start_line: 1,
					end_line: 5,
					identifier: "test",
					type: "function",
					fileHash: "hash",
					segmentHash: "segment-hash",
				},
			]
			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			await scanner.scanDirectory("/test")
			// Code chunks are embedded as documents: no model or input-type argument, so the
			// embedder never adds the model's query prefix to indexed code.
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalled()
			for (const call of mockEmbedder.createEmbeddings.mock.calls) {
				expect(call).toEqual([expect.arrayContaining(["test content"])])
			}
			expect(mockVectorStore.upsertPoints).toHaveBeenCalled()
		})

		it("should delete points for removed files", async () => {
			;(mockCacheManager.getAllHashes as any).mockReturnValue({ "old/file.js": "old-hash" })

			await scanner.scanDirectory("/test")
			expect(mockVectorStore.deletePointsByFilePath).toHaveBeenCalledWith("old/file.js")
			expect(mockCacheManager.deleteHash).toHaveBeenCalledWith("old/file.js")
		})

		it("should delete stale points and update hash when a modified file becomes empty or whitespace-only", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/emptied.js", "test/whitespace.js"], false])
			;(mockCacheManager.getHash as any).mockReturnValue("previous-hash")
			;(mockCodeParser.parseFile as any).mockImplementation(async (filePath: string) =>
				filePath.endsWith("emptied.js")
					? []
					: [
							{
								file_path: filePath,
								content: "   \n\t  ",
								start_line: 1,
								end_line: 1,
								identifier: "empty",
								type: "block",
								fileHash: "h",
								segmentHash: "s",
							},
						],
			)

			await scanner.scanDirectory("/test")

			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledWith(["test/emptied.js"])
			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledWith(["test/whitespace.js"])
			expect(mockCacheManager.updateHash).toHaveBeenCalledWith("test/emptied.js", expect.any(String))
			expect(mockCacheManager.updateHash).toHaveBeenCalledWith("test/whitespace.js", expect.any(String))
		})

		it("should filter out files in hidden directories", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			// Mock listFiles to return files including some in hidden directories
			vi.mocked(listFiles).mockResolvedValue([
				[
					"test/file1.js",
					"test/.hidden/file2.js",
					".git/config",
					"src/.next/static/file3.js",
					"normal/file4.js",
				],
				false,
			])

			// Mock parseFile to track which files are actually processed
			const processedFiles: string[] = []
			;(mockCodeParser.parseFile as any).mockImplementation((filePath: string) => {
				processedFiles.push(filePath)
				return []
			})

			await scanner.scanDirectory("/test")

			// Verify that only non-hidden files were processed
			expect(processedFiles).toEqual(["test/file1.js", "normal/file4.js"])
			expect(processedFiles).not.toContain("test/.hidden/file2.js")
			expect(processedFiles).not.toContain(".git/config")
			expect(processedFiles).not.toContain("src/.next/static/file3.js")

			// Verify the stats
			expect(mockCodeParser.parseFile).toHaveBeenCalledTimes(2)
		})

		it("should process markdown files alongside code files", async () => {
			// Create scanner without embedder to test the non-embedding path
			const scannerNoEmbeddings = new DirectoryScanner(
				null as any, // No embedder
				null as any, // No vector store
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
			)

			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/README.md", "test/app.js", "docs/guide.markdown"], false])

			const mockMarkdownBlocks: any[] = [
				{
					file_path: "test/README.md",
					content: "# Introduction\nThis is a comprehensive guide...",
					start_line: 1,
					end_line: 10,
					identifier: "Introduction",
					type: "markdown_header_h1",
					fileHash: "md-hash",
					segmentHash: "md-segment-hash",
				},
			]

			const mockJsBlocks: any[] = [
				{
					file_path: "test/app.js",
					content: "function main() { return 'hello'; }",
					start_line: 1,
					end_line: 3,
					identifier: "main",
					type: "function",
					fileHash: "js-hash",
					segmentHash: "js-segment-hash",
				},
			]

			const mockMarkdownBlocks2: any[] = [
				{
					file_path: "docs/guide.markdown",
					content: "## Getting Started\nFollow these steps...",
					start_line: 1,
					end_line: 8,
					identifier: "Getting Started",
					type: "markdown_header_h2",
					fileHash: "markdown-hash",
					segmentHash: "markdown-segment-hash",
				},
			]

			// Mock parseFile to return different blocks based on file extension
			;(mockCodeParser.parseFile as any).mockImplementation((filePath: string) => {
				if (filePath.endsWith(".md")) {
					return mockMarkdownBlocks
				} else if (filePath.endsWith(".markdown")) {
					return mockMarkdownBlocks2
				} else if (filePath.endsWith(".js")) {
					return mockJsBlocks
				}
				return []
			})

			const result = await scannerNoEmbeddings.scanDirectory("/test")

			// Verify all files were processed
			expect(mockCodeParser.parseFile).toHaveBeenCalledTimes(3)
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("test/README.md", expect.any(Object))
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("test/app.js", expect.any(Object))
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("docs/guide.markdown", expect.any(Object))

			// Verify processing still works without codeBlocks accumulation
			expect(result.stats.processed).toBe(3)
		})

		it("should generate unique point IDs for each block from the same file", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/large-doc.md"], false])

			// Mock multiple blocks from the same file with different segmentHash values
			const mockBlocks: any[] = [
				{
					file_path: "test/large-doc.md",
					content: "# Introduction\nThis is the intro section...",
					start_line: 1,
					end_line: 10,
					identifier: "Introduction",
					type: "markdown_header_h1",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-1",
				},
				{
					file_path: "test/large-doc.md",
					content: "## Getting Started\nHere's how to begin...",
					start_line: 11,
					end_line: 20,
					identifier: "Getting Started",
					type: "markdown_header_h2",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-2",
				},
				{
					file_path: "test/large-doc.md",
					content: "## Advanced Topics\nFor advanced users...",
					start_line: 21,
					end_line: 30,
					identifier: "Advanced Topics",
					type: "markdown_header_h2",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-3",
				},
			]

			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			await scanner.scanDirectory("/test")

			// Verify that upsertPoints was called with unique IDs for each block
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(1)
			const upsertCall = mockVectorStore.upsertPoints.mock.calls[0]
			const points = upsertCall[0]

			// Extract the IDs from the points
			const pointIds = points.map((point: any) => point.id)

			// Verify all IDs are unique
			expect(pointIds).toHaveLength(3)
			expect(new Set(pointIds).size).toBe(3) // All IDs should be unique

			// Verify that each point has the correct payload
			expect(points[0].payload.segmentHash).toBe("unique-segment-hash-1")
			expect(points[1].payload.segmentHash).toBe("unique-segment-hash-2")
			expect(points[2].payload.segmentHash).toBe("unique-segment-hash-3")
		})

		it("should stop processing files when signal is aborted", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js", "test/file3.js"], false])

			// Create an already-aborted signal
			const controller = new AbortController()
			controller.abort()

			const result = await scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)

			// No files should have been processed since signal was already aborted
			expect(mockCodeParser.parseFile).not.toHaveBeenCalled()
			expect(result.stats.processed).toBe(0)
		})

		it("should stop processing batches when signal is aborted mid-scan", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js"], false])

			const controller = new AbortController()

			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "function hello() {}",
					start_line: 1,
					end_line: 3,
					identifier: "hello",
					type: "function",
					fileHash: "hash1",
					segmentHash: "seg-hash-1",
				},
			]

			// Abort after first file is parsed
			;(mockCodeParser.parseFile as any).mockImplementation(async () => {
				controller.abort()
				return mockBlocks
			})

			// AbortError should propagate up (the orchestrator handles it in its catch block)
			await expect(
				scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal),
			).rejects.toThrow("Indexing aborted")
		})

		it("should not process deleted files when signal is aborted", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([[], false])

			// Set up cached files that would normally be detected as deleted
			;(mockCacheManager.getAllHashes as any).mockReturnValue({ "old/file.js": "old-hash" })

			// Create an already-aborted signal
			const controller = new AbortController()
			controller.abort()

			await scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)

			// Deleted file cleanup should not have run
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
		})
	})

	describe("embedding failure circuit breaker", () => {
		beforeEach(() => {
			vi.useFakeTimers()
			vi.mocked(TelemetryService.instance.captureEvent).mockClear()
		})

		afterEach(() => {
			vi.useRealTimers()
		})

		const makeDeferred = () => {
			let resolve!: () => void
			const promise = new Promise<void>((r) => {
				resolve = r
			})
			return { promise, resolve }
		}

		const makeBlocks = (filePath: string, count: number) =>
			Array.from({ length: count }, (_, i) => ({
				file_path: filePath,
				content: `block ${filePath} #${i}`,
				start_line: i + 1,
				end_line: i + 1,
				identifier: null,
				type: "chunk",
				fileHash: `hash-${filePath}`,
				segmentHash: `seg-${filePath}-${i}`,
			}))

		const flushMicrotasks = async (rounds = 10) => {
			for (let i = 0; i < rounds; i++) {
				await Promise.resolve()
			}
		}

		it("stops dispatching remaining batches after 3 consecutive embedding batch failures", async () => {
			const filePaths = Array.from({ length: 10 }, (_, i) => `test/file${i}.js`)
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([filePaths, false])
			;(mockCacheManager.getAllHashes as any).mockReturnValue({ "old/file.js": "old-hash" })

			const gates = filePaths.map(() => makeDeferred())
			;(mockCodeParser.parseFile as any).mockImplementation(async (filePath: string) => {
				const idx = filePaths.indexOf(filePath)
				await gates[idx].promise
				return makeBlocks(filePath, 2)
			})

			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("Connection error."))

			const circuitScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				2,
			)
			const onError = vi.fn()
			const scanPromise = circuitScanner.scanDirectory("/test", onError)

			for (let i = 0; i < 10; i++) {
				gates[i].resolve()
				await flushMicrotasks()
				await vi.runAllTimersAsync()
			}

			await scanPromise

			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(
				MAX_CONSECUTIVE_EMBEDDING_FAILURES * MAX_BATCH_RETRIES,
			)
			expect(onError).toHaveBeenCalledTimes(MAX_CONSECUTIVE_EMBEDDING_FAILURES)
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()

			const circuitBreakerEvents = vi
				.mocked(TelemetryService.instance.captureEvent)
				.mock.calls.filter(([, props]) => (props as any)?.circuitBreakerOpen === true)
			expect(circuitBreakerEvents).toHaveLength(1)
		})

		it("resets the consecutive failure counter after a successful batch", async () => {
			const filePaths = Array.from({ length: 6 }, (_, i) => `test/file${i}.js`)
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([filePaths, false])

			const gates = filePaths.map(() => makeDeferred())
			;(mockCodeParser.parseFile as any).mockImplementation(async (filePath: string) => {
				const idx = filePaths.indexOf(filePath)
				await gates[idx].promise
				return makeBlocks(filePath, 2)
			})

			// Batch 0 fails (count=1), batch 1 fails (count=2), batch 2 succeeds (count=0),
			// batch 3 fails (count=1), batch 4 fails (count=2), batch 5 succeeds (count=0).
			const failingBatches = new Set([0, 1, 3, 4])
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => {
				const match = texts[0]?.match(/file(\d+)\.js/)
				const batchIndex = match ? Number(match[1]) : -1
				if (failingBatches.has(batchIndex)) {
					throw new Error("Connection error.")
				}
				return { embeddings: texts.map(() => [0.1, 0.2]) }
			})

			const circuitScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				2,
			)
			const onError = vi.fn()
			const scanPromise = circuitScanner.scanDirectory("/test", onError)

			for (let i = 0; i < 6; i++) {
				gates[i].resolve()
				await flushMicrotasks()
				await vi.runAllTimersAsync()
			}

			await scanPromise

			// 4 failing batches * MAX_BATCH_RETRIES attempts + 2 succeeding batches * 1 attempt
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(4 * MAX_BATCH_RETRIES + 2)
			expect(onError).toHaveBeenCalledTimes(4)
			expect(mockCacheManager.updateHash).toHaveBeenCalled()

			const circuitBreakerEvents = vi
				.mocked(TelemetryService.instance.captureEvent)
				.mock.calls.filter(([, props]) => (props as any)?.circuitBreakerOpen === true)
			expect(circuitBreakerEvents).toHaveLength(0)
		})

		it("does not suppress AbortError or open the circuit breaker on user abort", async () => {
			const filePaths = ["test/file0.js", "test/file1.js"]
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([filePaths, false])

			const controller = new AbortController()
			;(mockCodeParser.parseFile as any).mockImplementation(async (filePath: string) => {
				controller.abort()
				return makeBlocks(filePath, 2)
			})

			const circuitScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				2,
			)

			await expect(
				circuitScanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal),
			).rejects.toThrow("Indexing aborted")

			const circuitBreakerEvents = vi
				.mocked(TelemetryService.instance.captureEvent)
				.mock.calls.filter(([, props]) => (props as any)?.circuitBreakerOpen === true)
			expect(circuitBreakerEvents).toHaveLength(0)
		})

		it("deletes old points for a modified file ONCE before its first batch is upserted", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/modified.js"], false])
			mockCacheManager.getHash.mockReturnValue("old-hash")
			;(mockCodeParser.parseFile as any).mockResolvedValue(makeBlocks("test/modified.js", 5))
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => ({
				embeddings: texts.map(() => [0.1, 0.2]),
			}))

			const multiBatchScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				2,
			)

			await multiBatchScanner.scanDirectory("/test")

			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(1)
			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledWith(["test/modified.js"])
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(3)
			expect(mockVectorStore.deletePointsByMultipleFilePaths.mock.invocationCallOrder[0]).toBeLessThan(
				mockVectorStore.upsertPoints.mock.invocationCallOrder[0],
			)
		})
	})
})
