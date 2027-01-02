import Anthropic from "@anthropic-ai/sdk"
import crypto from "crypto"

import { TelemetryEventName } from "@tumble-code/types"
import { TelemetryService } from "@tumble-code/telemetry"

import { t } from "../../i18n"
import { ApiHandler, ApiHandlerCreateMessageMetadata } from "../../api"
import { ApiMessage } from "../task-persistence/apiMessages"
import { maybeRemoveImageBlocks } from "../../api/transform/image-cleaning"
import { maxImagesForModel } from "../images/imageLimits"
import { supportPrompt } from "../../shared/support-prompt"
import { RooIgnoreController } from "../ignore/RooIgnoreController"
import type { ContextLedger } from "../context-management/ledger/types"
import { applyMicrocompactCleared } from "../context-management/microcompact"
import { applyReasoningTrims } from "../context-management/reasoningTrim"
import { escapeSystemReminderTags } from "./escapeSystemReminder"
import { fitSummaryRequest } from "./fitSummaryRequest"
import { generateFoldedFileContext } from "./foldedFileContext"
import { validateSummaryFacts } from "./factValidation"
import { transformMessagesForCondensing } from "./toolBlocksToText"
import {
	CONDENSE_KEEP_RECENT_MESSAGES,
	computeCondenseKeepBoundary,
	getMessagesSinceLastSummary,
	withoutTruncated,
} from "./historyView"
import { logger } from "../../utils/logging"

const SUMMARY_PROMPT = `You are a helpful AI assistant tasked with summarizing conversations.

CRITICAL: This is a summarization-only request. DO NOT call any tools or functions.
Your ONLY task is to analyze the conversation and produce a text summary.
Respond with text only - no tool calls will be processed.

CRITICAL: This summarization request is a SYSTEM OPERATION, not a user message.
When analyzing "user requests" and "user intent", completely EXCLUDE this summarization message.
The "most recent user request" and "next step" must be based on what the user was doing BEFORE this system message appeared.
The goal is for work to continue seamlessly after condensation - as if it never happened.`

/**
 * Injects synthetic tool_results for orphan tool_calls that don't have matching results.
 * This is necessary because OpenAI's Responses API rejects conversations with orphan tool_calls.
 * This can happen when the user triggers condense after receiving a tool_call (like attempt_completion)
 * but before responding to it.
 *
 * @param messages - The conversation messages to process
 * @returns The messages with synthetic tool_results appended if needed
 */
export function injectSyntheticToolResults(messages: ApiMessage[]): ApiMessage[] {
	// Find all tool_call IDs in assistant messages
	const toolCallIds = new Set<string>()
	// Find all tool_result IDs in user messages
	const toolResultIds = new Set<string>()

	for (const msg of messages) {
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "tool_use") {
					toolCallIds.add(block.id)
				}
			}
		}
		if (msg.role === "user" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "tool_result") {
					toolResultIds.add(block.tool_use_id)
				}
			}
		}
	}

	// Find orphans (tool_calls without matching tool_results)
	const orphanIds = [...toolCallIds].filter((id) => !toolResultIds.has(id))

	if (orphanIds.length === 0) {
		return messages
	}

	// Inject synthetic tool_results as a new user message
	const syntheticResults: Anthropic.Messages.ToolResultBlockParam[] = orphanIds.map((id) => ({
		type: "tool_result" as const,
		tool_use_id: id,
		content: "Context condensation triggered. Tool execution deferred.",
	}))

	const syntheticMessage: ApiMessage = {
		role: "user",
		content: syntheticResults,
		ts: Date.now(),
	}

	return [...messages, syntheticMessage]
}

const LEADING_COMMAND_ENVELOPE_REGEX = /^<command name="[^"\r\n]+">[\s\S]*?<\/command>/

/**
 * Extracts trusted top-level `<command name="...">...</command>` envelopes emitted
 * by slash-command expansion. Only accepts standalone text blocks consisting solely
 * of one or more top-level `<command name="...">...</command>` blocks separated by
 * blank lines, ignoring arbitrary `<command>` substrings embedded inside user prose,
 * `<user_message>` wrappers, or tool results.
 *
 * @param message - The message to extract command blocks from
 * @returns A string containing all command blocks found, or empty string if none
 */
export function extractCommandBlocks(message: ApiMessage): string {
	if (message.role !== "user") {
		return ""
	}

	const content = message.content
	const candidates: string[] =
		typeof content === "string"
			? [content]
			: Array.isArray(content)
				? content
						.filter((block): block is Anthropic.Messages.TextBlockParam => block.type === "text")
						.map((block) => block.text)
				: []

	const matches: string[] = []
	for (const candidate of candidates) {
		let remaining = candidate.trim()
		if (!remaining.startsWith('<command name="') || !remaining.endsWith("</command>")) {
			continue
		}

		const extracted: string[] = []
		let valid = true
		while (remaining.length > 0) {
			const match = remaining.match(LEADING_COMMAND_ENVELOPE_REGEX)
			if (!match) {
				valid = false
				break
			}
			extracted.push(match[0])
			remaining = remaining.slice(match[0].length)
			if (remaining.length > 0) {
				const sep = remaining.match(/^[ \t]*\r?\n[ \t]*\r?\n\s*/)
				if (!sep) {
					valid = false
					break
				}
				remaining = remaining.slice(sep[0].length)
			}
		}

		if (valid && extracted.length > 0) {
			matches.push(...extracted)
		}
	}

	return matches.join("\n")
}

export type SummarizeResponse = {
	messages: ApiMessage[] // The messages after summarization
	summary: string // The summary text; empty string for no summary
	cost: number // The cost of the summarization operation
	durationMs?: number // From sending the summary request to the end of its response; absent on failure
	newContextTokens?: number // The number of tokens in the context for the next API request
	error?: string // Populated iff the operation fails: error message shown to the user on failure (see Task.ts)
	errorDetails?: string // Detailed error information including stack trace and API error info
	condenseId?: string // The unique ID of the created Summary message, for linking to condense_context clineMessage
	factsChecked?: number // Critical ledger facts the summary was validated against (0 when no ledger was supplied)
	factsRecovered?: number // Critical facts the summary dropped and the addendum restored
}

export type SummarizeConversationOptions = {
	messages: ApiMessage[]
	/**
	 * What regular requests strip at send time (`Task.microcompactedIds`): cleared tool results and
	 * trimmed reasoning. Applied to the summary request only, never to the returned messages.
	 */
	clearedIds: ReadonlySet<string>
	apiHandler: ApiHandler
	systemPrompt: string
	taskId: string
	isAutomaticTrigger?: boolean
	customCondensingPrompt?: string
	metadata?: ApiHandlerCreateMessageMetadata
	environmentDetails?: string
	filesReadByRoo?: string[]
	cwd?: string
	rooIgnoreController?: RooIgnoreController
	/**
	 * Deterministic state ledger for the history being condensed. When supplied, the summary is
	 * checked against its critical facts and anything the model dropped is appended verbatim.
	 * Passed in rather than built here so the caller can share the single build it already does
	 * for microcompaction - and so this module keeps no dependency on the ledger builder, which
	 * imports `getEffectiveApiHistory` from here.
	 */
	ledger?: ContextLedger
	/**
	 * What the deterministic prune pass reclaimed before this summary was
	 * reached. Reported on the condense telemetry event so the metrics page can
	 * pair "pruning was not enough" rounds (this one, `summarySkipped: false`)
	 * with the rounds pruning alone resolved, which `manageContext` reports.
	 * Absent when no pruning happened, keeping the event's historical shape.
	 */
	pruneStats?: { prunedCount: number; bytesSaved: number }
}

/**
 * Summarizes the conversation messages using an LLM call.
 *
 * This implements the "fresh start" model where:
 * - The summary becomes a user message (not assistant)
 * - Post-condense, the model sees only the summary (true fresh start)
 * - All messages are still stored but tagged with condenseParent
 * - <command> blocks from the original task are preserved across condensings
 * - File context (folded code definitions) can be preserved for continuity
 *
 * Environment details handling:
 * - For AUTOMATIC condensing (isAutomaticTrigger=true): Environment details are included
 *   in the summary because the API request is already in progress and the next user
 *   message won't have fresh environment details injected.
 * - For MANUAL condensing (isAutomaticTrigger=false): Environment details are NOT included
 *   because fresh environment details will be injected on the very next turn via
 *   getEnvironmentDetails() in recursivelyMakeClineRequests().
 */

/** What a condense call cost, as the provider reported it. */
type CondenseUsage = {
	inputTokens: number
	outputTokens: number
	cacheReadTokens: number
	cacheWriteTokens: number
	totalCost?: number
}

/**
 * Report a condense call to the usage metrics.
 *
 * Condensing is a full API request - often the largest single request a long
 * task makes, since it sends the whole history - and it used to be recorded
 * only as "Context Condensed", an event with no figures. It is emitted here
 * with its own kind so the console can show what the machinery around the
 * conversation costs, separately from the conversation.
 *
 * The model is stated explicitly: telemetry otherwise labels an event with the
 * *current task's* model, and condensing routinely runs on its own profile (see
 * BackgroundModelHandler).
 */
function reportCondenseUsage(
	taskId: string,
	handler: ApiHandler,
	usage: CondenseUsage | undefined,
	durationMs: number,
): void {
	if (!TelemetryService.hasInstance()) {
		return
	}
	const model = handler.getModel?.()
	TelemetryService.instance.capture(TelemetryEventName.LLM_COMPLETION, {
		...(taskId && { taskId }),
		inputTokens: usage?.inputTokens ?? 0,
		outputTokens: usage?.outputTokens ?? 0,
		cacheReadTokens: usage?.cacheReadTokens ?? 0,
		cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
		cost: usage?.totalCost,
		durationMs,
		completionKind: "condense",
		usageReported: usage !== undefined,
		...(model?.id && { modelId: model.id }),
	})
}

/**
 * Stream a condense summary from `handler`, accumulating text/usage chunks.
 *
 * With the deep-rewrite `BackgroundModelHandler`, mid-stream fallback is
 * handled INSIDE the wrapper (it buffers the background stream and replays on
 * the fallback on a trigger error, discarding partial output). This function
 * therefore only sees the final, seamless stream and does not need its own
 * fallback retry - any error that reaches here is either a non-trigger (abort
 * / programmer error) or a foreground failure on a passthrough, both of which
 * must surface via the error-shaping path.
 *
 * Returns the trimmed summary plus accumulated cost/outputTokens. Throws on
 * stream errors, but attaches the partial cost accumulated so far as
 * `error.partialCost` so the caller can still account for spend from a failed
 * attempt (Claim 7: failed-condense cost must not be silently lost).
 */
async function streamSummary(
	handler: ApiHandler,
	promptToUse: string,
	requestMessages: Anthropic.Messages.MessageParam[],
	metadata: ApiHandlerCreateMessageMetadata | undefined,
): Promise<{ summary: string; cost: number; outputTokens: number; usage?: CondenseUsage }> {
	let summary = ""
	let cost = 0
	let outputTokens = 0
	let usage: CondenseUsage | undefined
	const stream = handler.createMessage(promptToUse, requestMessages, metadata)
	try {
		for await (const chunk of stream) {
			if (chunk.type === "text") {
				summary += chunk.text
			} else if (chunk.type === "usage") {
				// Accumulate usage: providers emit usage once at stream end
				// (OpenAI-family) or at message_delta boundaries (Anthropic).
				// Overwriting keeps the LAST usage chunk's totals, which for
				// end-of-stream providers is the full cost and for Anthropic
				// is the running cumulative total (Anthropic's message_delta
				// usage is cumulative). Either way the final value is correct.
				cost = chunk.totalCost ?? 0
				outputTokens = chunk.outputTokens ?? 0
				// Everything the chunk reports, not only the two fields the
				// summary itself needs: condensing is a real API call on a real
				// model and has to be accountable in the usage metrics like any
				// other. Keeping only cost/outputTokens is what made it invisible.
				usage = {
					inputTokens: chunk.inputTokens ?? 0,
					outputTokens: chunk.outputTokens ?? 0,
					cacheReadTokens: chunk.cacheReadTokens ?? 0,
					cacheWriteTokens: chunk.cacheWriteTokens ?? 0,
					totalCost: chunk.totalCost,
				}
			}
		}
	} catch (error) {
		// Attach the partial cost so the caller can account for spend from the
		// failed attempt. Anthropic emits usage mid-stream, so a failure after
		// a message_delta may have captured real spend that must not be lost.
		if (error instanceof Error && cost > 0) {
			;(error as Error & { partialCost?: number }).partialCost = cost
		}
		throw error
	}
	return { summary: summary.trim(), cost, outputTokens, usage }
}

/**
 * Builds the prompt and transformed messages sent to the condensing model.
 */
async function prepareSummaryRequest(options: {
	messagesToSummarize: ApiMessage[]
	clearedIds: ReadonlySet<string>
	apiHandler: ApiHandler
	customCondensingPrompt?: string
	metadata?: ApiHandlerCreateMessageMetadata
}): Promise<{ promptToUse: string; requestMessages: Anthropic.Messages.MessageParam[] }> {
	const { messagesToSummarize, clearedIds, apiHandler, customCondensingPrompt, metadata } = options

	// Use custom prompt if provided and non-empty, otherwise use the default CONDENSE prompt
	// This respects user's custom condensing prompt setting
	const condenseInstructions = customCondensingPrompt?.trim() || supportPrompt.default.CONDENSE

	const finalRequestMessage: Anthropic.MessageParam = {
		role: "user",
		content: condenseInstructions,
	}

	// Inject synthetic tool_results for orphan tool_calls to prevent API rejections
	// (e.g., when user triggers condense after receiving attempt_completion but before responding)
	const messagesWithToolResults = injectSyntheticToolResults(messagesToSummarize)

	// Note: this doesn't need to be a stream, consider using something like apiHandler.completePrompt
	const promptToUse = SUMMARY_PROMPT

	const fittedMessages = await fitSummaryRequest(
		// The condense handler may run another profile, whose learned limits are not known here.
		maybeRemoveImageBlocks(
			[
				...applyReasoningTrims(applyMicrocompactCleared(messagesWithToolResults, clearedIds), clearedIds),
				finalRequestMessage,
			],
			maxImagesForModel(apiHandler.getModel().info, undefined),
		),
		apiHandler,
		promptToUse,
	)

	// Transform tool_use and tool_result blocks to text representations.
	// This is necessary because some providers (like Bedrock via LiteLLM) require the `tools` parameter
	// when tool blocks are present. By converting them to text, we can send the conversation for
	// summarization without needing to pass the tools parameter.
	const requestMessages = transformMessagesForCondensing(fittedMessages).map(({ role, content }) => ({
		role,
		content,
	}))

	return { promptToUse, requestMessages }
}

/**
 * Builds the content blocks for the post-condense summary message: the model
 * summary, critical-fact addendum, preserved workflow `<command>` blocks,
 * folded file context, and (for automatic triggers) environment details.
 */
async function buildSummaryBlocks(options: {
	summary: string
	messages: ApiMessage[]
	recentTail: ApiMessage[]
	ledger?: ContextLedger
	filesReadByRoo?: string[]
	cwd?: string
	rooIgnoreController?: RooIgnoreController
	isAutomaticTrigger?: boolean
	environmentDetails?: string
}): Promise<{
	summaryContent: Anthropic.Messages.ContentBlockParam[]
	factCheck: ReturnType<typeof validateSummaryFacts>
}> {
	const {
		summary,
		messages,
		recentTail,
		ledger,
		filesReadByRoo,
		cwd,
		rooIgnoreController,
		isAutomaticTrigger,
		environmentDetails,
	} = options

	// Extract command blocks from the first message (original task)
	// These represent active workflows that must persist across condensings
	const firstMessage = messages[0]
	const commandBlocks = firstMessage ? extractCommandBlocks(firstMessage) : ""

	// Build the summary content as separate text blocks
	const summaryContent: Anthropic.Messages.ContentBlockParam[] = [
		{ type: "text", text: `## Conversation Summary\n${summary}` },
	]

	// Critical-fact validation. Deterministic, no model call, and it can only ADD text - a
	// summary that already carried everything is left exactly as the model wrote it.
	const retainedText = transformMessagesForCondensing(recentTail)
		.flatMap(({ content }) =>
			typeof content === "string" ? [content] : content.map((block) => (block.type === "text" ? block.text : "")),
		)
		.join("\n")
	const retainedToolUseIds = new Set<string>()
	for (const message of recentTail) {
		if (!Array.isArray(message.content)) {
			continue
		}
		for (const block of message.content) {
			if (block.type === "tool_result") {
				retainedToolUseIds.add(block.tool_use_id)
			}
		}
	}
	const factCheck = validateSummaryFacts(summary, ledger, { text: retainedText, toolUseIds: retainedToolUseIds })
	if (factCheck.addendum) {
		summaryContent.push({ type: "text", text: factCheck.addendum })
	}

	// Add command blocks (active workflows) in their own system-reminder block if present
	if (commandBlocks) {
		summaryContent.push({
			type: "text",
			text: `<system-reminder>
## Active Workflows
The following directives must be maintained across all future condensings:
${escapeSystemReminderTags(commandBlocks)}
</system-reminder>`,
		})
	}

	// Generate and add folded file context (smart code folding) if file paths are provided
	// Each file gets its own <system-reminder> block as a separate content block
	if (filesReadByRoo && filesReadByRoo.length > 0 && cwd) {
		try {
			const foldedResult = await generateFoldedFileContext(filesReadByRoo, {
				cwd,
				rooIgnoreController,
			})
			if (foldedResult.sections.length > 0) {
				for (const section of foldedResult.sections) {
					if (section.trim()) {
						summaryContent.push({
							type: "text",
							text: section,
						})
					}
				}
			}
		} catch (error) {
			logger.error("[summarizeConversation] Failed to generate folded file context:", error)
			// Continue without folded context - non-critical failure
		}
	}

	// Add environment details as a separate text block if provided AND this is an automatic trigger.
	// For manual condensing, fresh environment details will be injected on the next turn.
	// For automatic condensing, the API request is already in progress so we need them in the summary.
	if (isAutomaticTrigger && environmentDetails?.trim()) {
		summaryContent.push({
			type: "text",
			text: environmentDetails,
		})
	}

	return { summaryContent, factCheck }
}

/**
 * Places the summary message monotonically at the `keepBoundary` seam, tags the
 * older prefix with `condenseParent`, and appends the untouched recent tail.
 */
function assembleCondensedHistory(
	messages: ApiMessage[],
	keepBoundary: number,
	recentTail: ApiMessage[],
	summaryContent: Anthropic.Messages.ContentBlockParam[],
): { newMessages: ApiMessage[]; summaryMessage: ApiMessage; condenseId: string } {
	// Generate a unique condenseId for this summary
	const condenseId = crypto.randomUUID()

	// Place summaryMessage.ts monotonically at the keepBoundary seam:
	// when a recent raw tail is kept, sit strictly between the last condensed
	// message and the first kept tail message (never past the tail end).
	let summaryTs: number
	if (recentTail.length > 0) {
		const prevTs = keepBoundary > 0 ? messages[keepBoundary - 1]?.ts : undefined
		const nextTs = messages[keepBoundary]?.ts
		if (prevTs !== undefined && nextTs !== undefined && prevTs < nextTs) {
			summaryTs = nextTs - prevTs > 1 ? prevTs + 1 : (prevTs + nextTs) / 2
		} else if (nextTs !== undefined) {
			summaryTs = nextTs - 1
		} else if (prevTs !== undefined) {
			summaryTs = prevTs + 1
		} else {
			summaryTs = Date.now()
		}
	} else {
		const lastMsgTs = messages[messages.length - 1]?.ts ?? Date.now()
		summaryTs = lastMsgTs + 1
	}

	const summaryMessage: ApiMessage = {
		role: "user", // Fresh start model: summary is a user message
		content: summaryContent,
		ts: summaryTs,
		isSummary: true,
		condenseId, // Unique ID for this summary, used to track which messages it replaces
	}

	// NON-DESTRUCTIVE CONDENSE (with recent raw tail):
	// Tag the PREFIX (older messages) with condenseParent so they are filtered out
	// of the effective history, then place the summary, then keep the most-recent
	// messages RAW so the model retains its exact working set after the condense.
	//
	// Storage structure after condense:
	// [msg1(parent=X), ..., msgK(parent=X), summary(id=X), recentTail1, recentTail2, ...]
	//
	// Effective for API (getEffectiveApiHistory slices from the summary):
	// [summary, ...recentTail]  ← fresh start that still carries the recent turns
	//
	// On small histories computeCondenseKeepBoundary returns messages.length, so
	// the tail is empty and this reduces to the classic [..tagged, summary] shape.
	const newMessages: ApiMessage[] = []
	for (let i = 0; i < keepBoundary; i++) {
		const msg = messages[i]
		// Leave already-condensed messages as-is (nested condense is handled by filtering).
		newMessages.push(msg.condenseParent ? msg : { ...msg, condenseParent: condenseId })
	}
	newMessages.push(summaryMessage)
	for (const msg of recentTail) {
		newMessages.push(msg)
	}

	return { newMessages, summaryMessage, condenseId }
}

/**
 * Counts the post-condense context size: system prompt, summary message, tool
 * definitions, and any retained recent raw tail.
 */
async function countCondensedContextTokens(
	apiHandler: ApiHandler,
	systemPrompt: string,
	summaryMessage: ApiMessage,
	recentTail: ApiMessage[],
	metadata: ApiHandlerCreateMessageMetadata | undefined,
): Promise<number> {
	const systemPromptMessage: ApiMessage = { role: "user", content: systemPrompt }

	// Count actual summaryMessage content directly instead of using outputTokens as a proxy
	// This ensures we account for wrapper text (## Conversation Summary, <system-reminder>, <environment_details>)
	const contextBlocks = [systemPromptMessage, summaryMessage].flatMap((message) =>
		typeof message.content === "string" ? [{ text: message.content, type: "text" as const }] : message.content,
	)

	const messageTokens = await apiHandler.countTokens(contextBlocks)

	// Count tool definition tokens if tools are provided
	let toolTokens = 0
	if (metadata?.tools && metadata.tools.length > 0) {
		const toolsText = JSON.stringify(metadata.tools)
		toolTokens = await apiHandler.countTokens([{ text: toolsText, type: "text" }])
	}

	// The recent raw tail is also part of the post-condense context, so its tokens
	// must be included. Tool blocks are converted to text first so countTokens can
	// measure them uniformly across providers.
	let tailTokens = 0
	if (recentTail.length > 0) {
		const tailBlocks = transformMessagesForCondensing(recentTail).flatMap((message) =>
			typeof message.content === "string" ? [{ text: message.content, type: "text" as const }] : message.content,
		)
		if (tailBlocks.length > 0) {
			tailTokens = await apiHandler.countTokens(tailBlocks)
		}
	}

	return messageTokens + toolTokens + tailTokens
}

export async function summarizeConversation(options: SummarizeConversationOptions): Promise<SummarizeResponse> {
	const {
		messages,
		clearedIds,
		apiHandler,
		systemPrompt,
		taskId,
		isAutomaticTrigger,
		customCondensingPrompt,
		metadata,
		environmentDetails,
		filesReadByRoo,
		cwd,
		rooIgnoreController,
		ledger,
		pruneStats,
	} = options
	const response: SummarizeResponse = { messages, cost: 0, summary: "" }

	// Get messages to summarize (all messages since the last summary, if any)
	const messagesToSummarize = getMessagesSinceLastSummary(messages)

	if (messagesToSummarize.length <= 1) {
		const error =
			messages.length <= 1
				? t("common:errors.condense_not_enough_messages")
				: t("common:errors.condensed_recently")
		return { ...response, error }
	}

	// Check if there's a recent summary in the messages (edge case).
	// Account for the kept raw tail (CONDENSE_KEEP_RECENT_MESSAGES): right after condensing
	// with a tail, messagesToSummarize holds [summary, ...recentTail], so checking only
	// length <= 2 lets an immediate re-condense re-summarize the same kept tail.
	const visibleMessagesSinceSummary = withoutTruncated(messagesToSummarize)
	const recentSummaryExists = visibleMessagesSinceSummary.some((message: ApiMessage) => message.isSummary)

	if (recentSummaryExists && visibleMessagesSinceSummary.length <= 2 + CONDENSE_KEEP_RECENT_MESSAGES) {
		const error = t("common:errors.condensed_recently")
		return { ...response, error }
	}

	const { promptToUse, requestMessages } = await prepareSummaryRequest({
		messagesToSummarize,
		clearedIds,
		apiHandler,
		customCondensingPrompt,
		metadata,
	})

	let summary = ""
	let cost = 0
	let durationMs = 0

	// Background-model fallback is handled INSIDE the BackgroundModelHandler
	// wrapper (it buffers the background stream and, on a trigger error
	// mid-flight, discards the partial output and replays the producer against
	// the fallback). Any error that reaches this catch is therefore either a
	// non-trigger (abort / programmer error) or a genuine foreground failure
	// on a passthrough - both must surface via the error-shaping path so
	// cancellations still cancel condense. There is no bespoke retry here; the
	// wrapper is the single source of fallback policy and every consumer
	// (condense, memory, future features) gets it for free.
	try {
		const requestStartTs = performance.now()
		const result = await streamSummary(apiHandler, promptToUse, requestMessages, metadata)
		durationMs = Math.round(performance.now() - requestStartTs)
		summary = result.summary
		cost = result.cost
		reportCondenseUsage(taskId, apiHandler, result.usage, durationMs)
	} catch (error) {
		// Capture partial cost from the failed attempt (Claim 7: failed-condense
		// spend must not be silently lost - Anthropic emits usage mid-stream).
		const partialCost = (error as Error & { partialCost?: number })?.partialCost
		if (typeof partialCost === "number" && partialCost > 0) cost = partialCost

		logger.error("Error during condensing API call:", error)
		const errorMessage = error instanceof Error ? error.message : String(error)

		const errorDetails = describeCondenseError(error)

		return {
			...response,
			cost,
			error: t("common:errors.condense_api_failed", { message: errorMessage }),
			errorDetails,
		}
	}

	summary = summary.trim()

	if (summary.length === 0) {
		const error = t("common:errors.condense_failed")
		return { ...response, cost, error }
	}

	// Computed before building the summary blocks because the fact check needs to know what
	// survives the condense verbatim: a fact still sitting in the kept raw tail was never at risk.
	const keepBoundary = computeCondenseKeepBoundary(messages)
	const recentTail = messages.slice(keepBoundary)

	const { summaryContent, factCheck } = await buildSummaryBlocks({
		summary,
		messages,
		recentTail,
		ledger,
		filesReadByRoo,
		cwd,
		rooIgnoreController,
		isAutomaticTrigger,
		environmentDetails,
	})

	const { newMessages, summaryMessage, condenseId } = assembleCondensedHistory(
		messages,
		keepBoundary,
		recentTail,
		summaryContent,
	)

	const newContextTokens = await countCondensedContextTokens(
		apiHandler,
		systemPrompt,
		summaryMessage,
		recentTail,
		metadata,
	)

	// Emit only after the summary succeeded and was assembled.
	// Only widen the event when a prune actually ran, so rounds that never
	// reached the pruner keep emitting exactly the properties they always did.
	TelemetryService.instance.capture(TelemetryEventName.CONTEXT_CONDENSED, {
		taskId,
		isAutomaticTrigger: isAutomaticTrigger ?? false,
		usedCustomPrompt: !!customCondensingPrompt?.trim(),
		...(pruneStats && { ...pruneStats, summarySkipped: false }),
	})

	return {
		messages: newMessages,
		summary,
		cost,
		durationMs,
		newContextTokens,
		condenseId,
		factsChecked: factCheck.checked,
		factsRecovered: factCheck.missing.length,
	}
}

/**
 * The error details shown with a failed condense: the message plus the HTTP
 * status, error code, API response and response body an API error carries.
 */
function describeCondenseError(error: unknown): string {
	let errorDetails = ""
	if (error instanceof Error) {
		errorDetails = `Error: ${error.message}`
		// Capture any additional API error properties
		const anyError = error as unknown as Record<string, unknown>
		if (anyError.status) {
			errorDetails += `\n\nHTTP Status: ${anyError.status}`
		}
		if (anyError.code) {
			errorDetails += `\nError Code: ${anyError.code}`
		}
		if (anyError.response) {
			try {
				errorDetails += `\n\nAPI Response:\n${JSON.stringify(anyError.response, null, 2)}`
			} catch {
				errorDetails += `\n\nAPI Response: [Unable to serialize]`
			}
		}
		if (anyError.body) {
			try {
				errorDetails += `\n\nResponse Body:\n${JSON.stringify(anyError.body, null, 2)}`
			} catch {
				errorDetails += `\n\nResponse Body: [Unable to serialize]`
			}
		}
	} else {
		errorDetails = String(error)
	}
	return errorDetails
}
