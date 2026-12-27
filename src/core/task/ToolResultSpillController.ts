import * as fs from "fs/promises"
import type { Anthropic } from "@anthropic-ai/sdk"
import { ARTIFACT_SPILL_DEFAULTS, resolveExecutionPolicy } from "@tumble-code/types"

import { logger } from "../../utils/logging"
import { ArtifactStore } from "../artifacts/ArtifactStore"
import { applyCompactToolResultCap, applyToolResultSpill, type ToolResultSpillContext } from "../artifacts/spillPolicy"

export interface ToolResultSpillHost {
	readonly taskId: string
	readonly globalStoragePath: string
	readonly apiConfiguration: { compactProfile?: boolean }
	readonly userMessageContent: (
		Anthropic.TextBlockParam | Anthropic.ImageBlockParam | Anthropic.ToolResultBlockParam
	)[]
}

/**
 * Owns a task's artifact store, push-time tool-result spill policy, inline compact cap,
 * and pending background spill writes so `Task.ts` stays focused on task coordination.
 */
export class ToolResultSpillController {
	private toolResultSpill?: ToolResultSpillContext
	private artifactStore?: ArtifactStore
	private artifactStoreInit?: Promise<void>
	private readonly pendingToolResultSpills = new Set<Promise<void>>()

	constructor(private readonly host: ToolResultSpillHost) {}

	/** Bytes one tool result may keep inline, as `ensureToolResultSpill` last set it. */
	get inlineBudget(): number {
		return this.toolResultSpill?.maxInlineBytes ?? ARTIFACT_SPILL_DEFAULTS.DEFAULT_INLINE_TOOL_RESULT_BYTES
	}

	/**
	 * Resolves (once) the artifact store for this task. Failure is non-fatal and
	 * callers degrade to keeping results inline.
	 */
	async getArtifactStore(): Promise<ArtifactStore | undefined> {
		if (this.artifactStore) {
			return this.artifactStore
		}

		if (!this.artifactStoreInit) {
			this.artifactStoreInit = (async () => {
				try {
					this.artifactStore = await ArtifactStore.forTask(this.host.globalStoragePath, this.host.taskId)
				} catch (error) {
					logger.warn("[Task#getArtifactStore] Artifact store unavailable:", error)
				} finally {
					this.artifactStoreInit = undefined
				}
			})()
		}

		await this.artifactStoreInit
		return this.artifactStore
	}

	/** Prepares or refreshes the tool-result spill budget for this task. */
	async ensureToolResultSpill(maxInlineBytes: number): Promise<void> {
		if (this.toolResultSpill?.store) {
			this.toolResultSpill.maxInlineBytes = maxInlineBytes
			return
		}

		this.toolResultSpill = { store: await this.getArtifactStore(), maxInlineBytes }
	}

	/**
	 * Push a `tool_result` block ahead of any non-`tool_result` block in `userMessageContent`,
	 * deduplicating by `tool_use_id` and applying either the inline compact cap or background spill.
	 */
	pushToolResult(toolResult: Anthropic.ToolResultBlockParam, options?: { toolName?: string }): boolean {
		const existingResult = this.host.userMessageContent.find(
			(block): block is Anthropic.ToolResultBlockParam =>
				block.type === "tool_result" && block.tool_use_id === toolResult.tool_use_id,
		)
		if (existingResult) {
			logger.warn(
				`[Task#pushToolResultToUserContent] Skipping duplicate tool_result for tool_use_id: ${toolResult.tool_use_id}`,
			)
			return false
		}

		// Controlled by ExecutionPolicy.toolResultMode: compact profiles cut inline
		// instead of spilling to artifacts because read_artifact is not offered there.
		if (resolveExecutionPolicy(this.host.apiConfiguration).toolResultMode === "inline-cap") {
			const content =
				typeof toolResult.content === "string"
					? applyCompactToolResultCap(toolResult.content, options?.toolName, this.inlineBudget)
					: toolResult.content
			this.insertToolResult(content === toolResult.content ? toolResult : { ...toolResult, content })
			return true
		}

		this.insertToolResult(toolResult)

		if (typeof toolResult.content === "string" && this.toolResultSpill) {
			this.spillInBackground(toolResult, toolResult.content, options?.toolName, this.toolResultSpill)
		}

		return true
	}

	private insertToolResult(toolResult: Anthropic.ToolResultBlockParam): void {
		const firstOther = this.host.userMessageContent.findIndex((block) => block.type !== "tool_result")
		if (firstOther === -1) {
			this.host.userMessageContent.push(toolResult)
		} else {
			this.host.userMessageContent.splice(firstOther, 0, toolResult)
		}
	}

	private spillInBackground(
		block: Anthropic.ToolResultBlockParam,
		text: string,
		toolName: string | undefined,
		context: ToolResultSpillContext,
	): void {
		const pending = applyToolResultSpill(text, toolName, context)
			.then((spilled) => {
				if (spilled.text === text) {
					return
				}

				const index = this.host.userMessageContent.indexOf(block)
				if (index === -1) {
					const orphan = spilled.artifactPath
					if (orphan) {
						void fs.unlink(orphan).catch((error) =>
							logger.debug(`[Task] orphaned spill artifact not removed: ${String(error)}`, {
								orphan,
							}),
						)
					}
					return
				}

				this.host.userMessageContent[index] = { ...block, content: spilled.text }
			})
			.catch((error) => {
				logger.warn(`[Task#${this.host.taskId}] tool-result spill failed, keeping the result inline:`, error)
			})
			.finally(() => {
				this.pendingToolResultSpills.delete(pending)
			})

		this.pendingToolResultSpills.add(pending)
	}

	/** Waits until every pending tool-result spill has settled. */
	async settlePendingSpills(): Promise<void> {
		while (this.pendingToolResultSpills.size > 0) {
			await Promise.all([...this.pendingToolResultSpills])
		}
	}
}
