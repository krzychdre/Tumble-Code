import { safeWriteJson } from "@tumble-code/core/fs"
import * as path from "path"
import * as vscode from "vscode"
import { getTaskDirectoryPath } from "../../utils/storage"
import { GlobalFileNames } from "../../shared/globalFileNames"
import { fileExistsAtPath } from "../../utils/fs"
import fs from "fs/promises"
import { ContextProxy } from "../config/ContextProxy"
import type { FileMetadataEntry, RecordSource, TaskMetadata } from "./FileContextTrackerTypes"
import { ClineProvider } from "../webview/ClineProvider"
import { logger } from "../../utils/logging"

// This class is responsible for tracking file operations that may result in stale context.
// If a user modifies a file outside of Roo, the context may become stale and need to be updated.
// We do not want Roo to reload the context every time a file is modified, so we use this class merely
// to inform Roo that the change has occurred, and tell Roo to reload the file before making
// any changes to it. This fixes an issue with diff editing, where Roo was unable to complete a diff edit.

// FileContextTracker
//
// This class is responsible for tracking file operations.
// If the full contents of a file are passed to Roo via a tool, mention, or edit, the file is marked as active.
// If a file is modified outside of Roo, we detect and track this change to prevent stale context.
export class FileContextTracker {
	readonly taskId: string
	private providerRef: WeakRef<ClineProvider>

	// File tracking and watching: a single workspace-scoped watcher filters
	// events against the tracked relative paths instead of allocating one OS
	// watcher per file.
	private watcher?: vscode.FileSystemWatcher
	private watcherCwd?: string
	private watcherDisposables: vscode.Disposable[] = []
	private trackedPaths = new Map<string, string>()
	private externalWatchers = new Map<string, { watcher: vscode.FileSystemWatcher; disposable: vscode.Disposable }>()
	private recentlyModifiedFiles = new Set<string>()
	private recentlyEditedByRoo = new Set<string>()
	private checkpointPossibleFiles = new Set<string>()

	// In-memory metadata cache + serialized debounced persistence
	private metadataCache?: TaskMetadata
	private metadataLoadPromise?: Promise<TaskMetadata>
	private writeChain: Promise<void> = Promise.resolve()
	private saveDebounceTimer?: NodeJS.Timeout
	private dirty = false
	private disposed = false
	private static readonly SAVE_DEBOUNCE_MS = 750

	constructor(provider: ClineProvider, taskId: string) {
		this.providerRef = new WeakRef(provider)
		this.taskId = taskId
	}

	private normalizeRelativePath(cwd: string, filePath: string): { key: string; isOutsideCwd: boolean } {
		const resolved = path.resolve(cwd, filePath)
		const rel = path.relative(cwd, resolved)
		const isOutsideCwd = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
		const normalized = path.posix.normalize((isOutsideCwd ? resolved : rel).replace(/\\/g, "/"))
		return {
			key: process.platform === "win32" ? normalized.toLowerCase() : normalized,
			isOutsideCwd,
		}
	}

	// Gets the current working directory or returns undefined if it cannot be determined
	private getCwd(): string | undefined {
		const cwd = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath).at(0)
		if (!cwd) {
			logger.info("No workspace folder available - cannot determine current working directory")
		}
		return cwd
	}

	private disposeWatcher(): void {
		for (const disposable of this.watcherDisposables) {
			disposable.dispose()
		}
		this.watcherDisposables = []
		this.watcher = undefined
		this.watcherCwd = undefined
		for (const { disposable, watcher } of this.externalWatchers.values()) {
			disposable.dispose()
			watcher.dispose()
		}
		this.externalWatchers.clear()
	}

	private handleFileChanged(trackedPath: string): void {
		if (this.recentlyEditedByRoo.has(trackedPath)) {
			this.recentlyEditedByRoo.delete(trackedPath) // This was an edit by Roo, no need to inform Roo
		} else {
			this.recentlyModifiedFiles.add(trackedPath) // This was a user edit, we will inform Roo
			void this.trackFileContext(trackedPath, "user_edited") // Update the task metadata with file tracking
		}
	}

	// Registers `filePath` with the single workspace-scoped file watcher,
	// falling back to a per-file watcher for paths outside `cwd`.
	async setupFileWatcher(filePath: string) {
		if (this.disposed) {
			return
		}
		const cwd = this.getCwd()
		if (!cwd) {
			return
		}

		const { key, isOutsideCwd } = this.normalizeRelativePath(cwd, filePath)

		if (isOutsideCwd) {
			if (this.externalWatchers.has(key)) {
				return
			}
			const fileUri = vscode.Uri.file(path.resolve(cwd, filePath))
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(path.dirname(fileUri.fsPath), path.basename(fileUri.fsPath)),
			)
			const disposable = watcher.onDidChange(() => {
				this.handleFileChanged(filePath)
			})
			this.externalWatchers.set(key, { watcher, disposable })
			return
		}

		this.trackedPaths.set(key, filePath)

		if (this.watcher && this.watcherCwd === cwd) {
			return
		}

		for (const disposable of this.watcherDisposables) {
			disposable.dispose()
		}
		this.watcherDisposables = []
		this.watcher = undefined
		this.watcherCwd = undefined

		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(cwd, "**/*"))
		const changeDisposable = watcher.onDidChange((uri) => {
			const { key: changedKey } = this.normalizeRelativePath(cwd, uri.fsPath)
			const trackedPath = this.trackedPaths.get(changedKey)
			if (!trackedPath) {
				return
			}
			this.handleFileChanged(trackedPath)
		})

		this.watcher = watcher
		this.watcherCwd = cwd
		this.watcherDisposables.push(changeDisposable, watcher)
	}

	// Tracks a file operation in metadata and sets up a watcher for the file
	// This is the main entry point for FileContextTracker and is called when a file is passed to Roo via a tool, mention, or edit.
	async trackFileContext(filePath: string, operation: RecordSource) {
		try {
			const cwd = this.getCwd()
			if (!cwd) {
				return
			}

			await this.addFileToFileContextTracker(this.taskId, filePath, operation)

			// Set up file watcher for this file
			await this.setupFileWatcher(filePath)
		} catch (error) {
			logger.error("Failed to track file operation:", error)
		}
	}

	public getContextProxy(): ContextProxy | undefined {
		const provider = this.providerRef.deref()
		if (!provider) {
			logger.error("ClineProvider reference is no longer valid")
			return undefined
		}
		const context = provider.contextProxy

		if (!context) {
			logger.error("Context is not available")
			return undefined
		}

		return context
	}

	// Gets task metadata from memory (for the active task) or storage (deduplicating concurrent initial loads)
	async getTaskMetadata(taskId: string): Promise<TaskMetadata> {
		if (taskId === this.taskId && this.metadataCache) {
			return this.metadataCache
		}
		if (taskId === this.taskId && this.metadataLoadPromise) {
			return this.metadataLoadPromise
		}

		const load = async (): Promise<TaskMetadata> => {
			const globalStoragePath = this.getContextProxy()?.globalStorageUri.fsPath ?? ""
			const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId)
			const filePath = path.join(taskDir, GlobalFileNames.taskMetadata)
			try {
				if (await fileExistsAtPath(filePath)) {
					return JSON.parse(await fs.readFile(filePath, "utf8"))
				}
			} catch (error) {
				logger.error("Failed to read task metadata:", error)
			}
			return { files_in_context: [] }
		}

		if (taskId !== this.taskId) {
			return load()
		}

		this.metadataLoadPromise = load()
			.then((loaded) => {
				if (!this.metadataCache) {
					this.metadataCache = loaded
				}
				return this.metadataCache
			})
			.finally(() => {
				this.metadataLoadPromise = undefined
			})
		return this.metadataLoadPromise
	}

	private async persistTaskMetadata(taskId: string, metadata: TaskMetadata): Promise<void> {
		try {
			const globalStoragePath = this.getContextProxy()?.globalStorageUri.fsPath
			if (!globalStoragePath) {
				return
			}
			const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId)
			const filePath = path.join(taskDir, GlobalFileNames.taskMetadata)
			await safeWriteJson(filePath, metadata)
		} catch (error) {
			logger.error("Failed to save task metadata:", error)
		}
	}

	private enqueueWrite(taskId: string, metadata: TaskMetadata): Promise<void> {
		const snapshot: TaskMetadata = {
			files_in_context: metadata.files_in_context.map((entry) => ({ ...entry })),
		}
		this.writeChain = this.writeChain.then(() => this.persistTaskMetadata(taskId, snapshot))
		return this.writeChain
	}

	private scheduleMetadataSave(): void {
		if (this.disposed) {
			return
		}
		if (this.saveDebounceTimer) {
			clearTimeout(this.saveDebounceTimer)
		}
		this.saveDebounceTimer = setTimeout(() => {
			this.saveDebounceTimer = undefined
			void this.flushPendingSave()
		}, FileContextTracker.SAVE_DEBOUNCE_MS)
		this.saveDebounceTimer.unref?.()
	}

	// Flushes any debounced metadata write through the serialized promise chain.
	async flushPendingSave(): Promise<void> {
		if (this.saveDebounceTimer) {
			clearTimeout(this.saveDebounceTimer)
			this.saveDebounceTimer = undefined
		}
		if (!this.dirty || !this.metadataCache) {
			await this.writeChain
			return
		}
		this.dirty = false
		await this.enqueueWrite(this.taskId, this.metadataCache)
	}

	// Saves task metadata: updates in-memory cache and debounces disk writes for this task.
	async saveTaskMetadata(taskId: string, metadata: TaskMetadata) {
		if (taskId === this.taskId) {
			this.metadataCache = metadata
			if (this.disposed) {
				return
			}
			this.dirty = true
			this.scheduleMetadataSave()
			return
		}
		await this.enqueueWrite(taskId, metadata)
	}

	// Upserts the latest metadata entry per path in memory and schedules a debounced write
	// instead of appending "stale" duplicates on every read/edit.
	async addFileToFileContextTracker(taskId: string, filePath: string, source: RecordSource) {
		try {
			const metadata = await this.getTaskMetadata(taskId)
			const now = Date.now()

			let latestRooRead: number | null = null
			let latestRooEdit: number | null = null
			let latestUserEdit: number | null = null
			let priorReadSource: "read_tool" | "file_mentioned" | undefined
			const remaining: FileMetadataEntry[] = []

			for (const entry of metadata.files_in_context) {
				if (entry.path === filePath) {
					if (entry.record_source === "read_tool" || entry.record_source === "file_mentioned") {
						priorReadSource = entry.record_source
					}
					if (
						entry.roo_read_date != null &&
						(latestRooRead === null || entry.roo_read_date > latestRooRead)
					) {
						latestRooRead = entry.roo_read_date
					}
					if (
						entry.roo_edit_date != null &&
						(latestRooEdit === null || entry.roo_edit_date > latestRooEdit)
					) {
						latestRooEdit = entry.roo_edit_date
					}
					if (
						entry.user_edit_date != null &&
						(latestUserEdit === null || entry.user_edit_date > latestUserEdit)
					) {
						latestUserEdit = entry.user_edit_date
					}
				} else {
					remaining.push(entry)
				}
			}

			// Preserve read_tool/file_mentioned record_source across subsequent edits
			// so getFilesReadByRoo() keeps returning files Roo actually read.
			const effectiveSource: RecordSource =
				(source === "user_edited" || source === "roo_edited") && priorReadSource ? priorReadSource : source

			const updatedEntry: FileMetadataEntry = {
				path: filePath,
				record_state: "active",
				record_source: effectiveSource,
				roo_read_date: latestRooRead,
				roo_edit_date: latestRooEdit,
				user_edit_date: latestUserEdit,
			}

			switch (source) {
				// user_edited: The user has edited the file
				case "user_edited":
					updatedEntry.user_edit_date = now
					this.recentlyModifiedFiles.add(filePath)
					break

				// roo_edited: Roo has edited the file
				case "roo_edited":
					updatedEntry.roo_read_date = now
					updatedEntry.roo_edit_date = now
					this.checkpointPossibleFiles.add(filePath)
					this.markFileAsEditedByRoo(filePath)
					break

				// read_tool/file_mentioned: Roo has read the file via a tool or file mention
				case "read_tool":
				case "file_mentioned":
					updatedEntry.roo_read_date = now
					break
			}

			remaining.push(updatedEntry)
			metadata.files_in_context = remaining
			await this.saveTaskMetadata(taskId, metadata)
		} catch (error) {
			logger.error("Failed to add file to metadata:", error)
		}
	}

	// Returns (and then clears) the set of recently modified files
	getAndClearRecentlyModifiedFiles(): string[] {
		const files = Array.from(this.recentlyModifiedFiles)
		this.recentlyModifiedFiles.clear()
		return files
	}

	/**
	 * Read-only check for whether a file was modified externally since Roo last
	 * read or edited it, without clearing the tracker set.
	 */
	hasRecentlyModifiedFile(filePath: string): boolean {
		if (this.recentlyModifiedFiles.has(filePath)) {
			return true
		}
		const normalized = path.posix.normalize(filePath.replace(/\\/g, "/"))
		for (const modified of this.recentlyModifiedFiles) {
			if (path.posix.normalize(modified.replace(/\\/g, "/")) === normalized) {
				return true
			}
		}
		return false
	}

	/**
	 * Gets a list of unique file paths that Roo has read during this task.
	 * Files are sorted by most recently read first, so if there's a character
	 * budget during folded context generation, the most relevant (recent) files
	 * are prioritized.
	 *
	 * @param sinceTimestamp - Optional timestamp to filter files read after this time
	 * @returns Array of unique file paths that have been read, most recent first
	 */
	async getFilesReadByRoo(sinceTimestamp?: number): Promise<string[]> {
		try {
			const metadata = await this.getTaskMetadata(this.taskId)

			const readEntries = metadata.files_in_context.filter((entry) => {
				// Only include files that were read by Roo (not user edits)
				const isReadByRoo = entry.record_source === "read_tool" || entry.record_source === "file_mentioned"
				if (!isReadByRoo) {
					return false
				}

				// If sinceTimestamp is provided, only include files read after that time
				if (sinceTimestamp && entry.roo_read_date) {
					return entry.roo_read_date >= sinceTimestamp
				}

				return true
			})

			// Sort by roo_read_date descending (most recent first)
			// Entries without a date go to the end
			readEntries.sort((a, b) => {
				const dateA = a.roo_read_date ?? 0
				const dateB = b.roo_read_date ?? 0
				return dateB - dateA
			})

			// Deduplicate while preserving order (first occurrence = most recent read)
			const seen = new Set<string>()
			const uniquePaths: string[] = []
			for (const entry of readEntries) {
				if (!seen.has(entry.path)) {
					seen.add(entry.path)
					uniquePaths.push(entry.path)
				}
			}

			return uniquePaths
		} catch (error) {
			logger.error("Failed to get files read by Roo:", error)
			return []
		}
	}

	getAndClearCheckpointPossibleFile(): string[] {
		const files = Array.from(this.checkpointPossibleFiles)
		this.checkpointPossibleFiles.clear()
		return files
	}

	// Marks a file as edited by Roo to prevent false positives in file watchers
	markFileAsEditedByRoo(filePath: string): void {
		this.recentlyEditedByRoo.add(filePath)
	}

	// Disposes the workspace watcher and flushes any pending debounced metadata write.
	dispose(): void {
		this.disposed = true
		void this.flushPendingSave()
		this.disposeWatcher()
		this.trackedPaths.clear()
	}
}
