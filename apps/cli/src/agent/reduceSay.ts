/**
 * Reduction logic for extension "say" messages in the CLI transcript reducer.
 */

import type { ClineApiReqInfo, ClineSay } from "@tumble-code/types"
import { parseToolPayloadText, safeJsonParse } from "@tumble-code/core/cli"

import type { TUIMessage, ToolData } from "../ui/types.js"
import { extractToolData } from "../ui/utils/tools.js"
import { describeApiRetry } from "./api-retry.js"
import { streamClassOf, type Reduction } from "./streamMerge.js"

/** Parse an `api_req_started` payload silently, returning undefined for non-JSON text. */
function parseApiReqInfo(text: string): ClineApiReqInfo | undefined {
	const info = safeJsonParse<ClineApiReqInfo>(text, undefined, false)
	return info && typeof info === "object" ? info : undefined
}

/** Whether a parsed `ClineApiReqInfo` carries local inference metrics. */
function hasInferenceMetrics(info: ClineApiReqInfo): boolean {
	return typeof info.tokensOut === "number" || typeof info.durationMs === "number" || typeof info.ttftMs === "number"
}

/**
 * Map an extension "say" message to a transcript row.
 */
export function reduceSay(r: Reduction, ts: number, say: ClineSay, text: string, partial: boolean): void {
	const rawMessageId = ts.toString()

	// Route a delivery for a restarted stream to the message that carries it
	// (see the merge block below).
	let messageId = r.mergedTarget(rawMessageId) ?? rawMessageId

	if (say === "checkpoint_saved") {
		return
	}

	if (say === "api_req_started") {
		// Not a row, but it opens the next request to the model: the spinner
		// times the current step from here.
		r.emit({ type: "markStepStarted", ts })
		// The server reports a request's tokens only with its last chunk, and
		// the core then writes them into this same message. Until then the
		// spinner estimates the step's output from what has streamed in.
		const info = parseApiReqInfo(text)
		if (info) {
			if (typeof info.tokensIn === "number" || typeof info.tokensOut === "number") {
				r.emit({ type: "markStepCounted", ts })
			}
			if (!partial && hasInferenceMetrics(info) && (r.lastApiReqInfoTs === null || ts >= r.lastApiReqInfoTs)) {
				r.lastApiReqInfoTs = ts
				r.emit({ type: "setLastApiReqInfo", info })
			}
		}
		return
	}

	if (say === "user_feedback") {
		if (r.hasSeen(messageId)) {
			return
		}
		r.markSeen(messageId)
		// A new user turn begins here: the next assistant reply is a NEW
		// answer, so the same text must be allowed to render again. Reset the
		// greeting-dedupe marker at the user-turn boundary; without this,
		// byte-identical follow-up answers would be wrongly suppressed. The
		// marker still holds DURING a single assistant turn (partial updates
		// append via `messageUpdated`), so the in-turn duplicate collapse keeps
		// working.
		r.lastStreamed = { answer: null, reasoning: null }
		// A reply typed here is on screen already; one sent from elsewhere
		// (the cloud web page) or read from a resumed task's history is not.
		const echo = r.messages.find((m) => m.awaitsEcho && !r.hasSeen(m.id) && m.content === text)
		if (echo) {
			r.markSeen(echo.id)
		} else {
			r.addMessage({ id: messageId, role: "user", content: text, originalType: say })
		}
		return
	}

	// Skip the first text message ONLY for new tasks, not resumed tasks. When
	// resuming, all historical messages are shown, including the first one.
	if (say === "text" && !r.firstTextMessageSkipped && !r.isResumingTask) {
		r.firstTextMessageSkipped = true
		r.markSeen(messageId)
		return
	}

	// The core streams an answer as many updates carrying ONE ts and
	// partial=true, then finalizes it with the SAME ts and partial=false
	// (TaskAskSay.ts replaces the partial in place; TaskStreamProcessor.ts does
	// the same for reasoning). That finalization must reach the transcript,
	// otherwise our copy stays partial forever and `getStaticCount` never
	// promotes the message into <Static>, so the answer only ever renders
	// through the height-clamped dynamic tail and the user cannot read it.
	let existing = r.findMessage(messageId)
	const streamClass = streamClassOf(say)
	const streamed = streamClass ? r.lastStreamed[streamClass] : null

	// Merge a stream the core restarted under a new ts.
	//
	// `Task.say()` only continues a partial in place while that partial is
	// still the LAST message (TaskAskSay.ts:551-554). A model that interleaves
	// reasoning and text breaks that condition, so the core appends a NEW
	// message for the rest of the same answer and abandons the old one, which
	// keeps `partial: true` for the rest of the task. Rendering both puts a
	// truncated fragment ("Dzi") above the full answer, and the abandoned
	// partial also keeps every later message out of the static scrollback.
	//
	// The rest of a stream always starts with what we have already rendered
	// for it, because the core re-says the whole accumulated block on every
	// chunk. That prefix test is what separates a restarted stream from a
	// genuinely new message (a second text block after a tool call does not
	// repeat the first one).
	//
	// Only while the turn is streaming: `getStaticCount` never promotes a
	// partial message while loading, so the message we merge into is
	// guaranteed to be still re-rendered. Once idle it may already be printed
	// into scrollback, where nothing can rewrite it (ink's <Static> prints each
	// item once), so the delivery has to render on its own.
	if (
		!existing &&
		streamed &&
		streamed.id !== messageId &&
		text !== "" &&
		text.startsWith(streamed.text) &&
		r.isLoading
	) {
		const restarted = r.findMessage(streamed.id)

		if (restarted?.partial === true) {
			r.mergeInto(rawMessageId, streamed.id)
			messageId = streamed.id
			existing = restarted
		}
	}

	// Route every delivery of ONE command execution's output to ONE row.
	//
	// The core emits the first chunk as `say: command_output` partial, then the
	// non-blocking `ask: command_output` ("leave it running?") lands in the
	// same millisecond, which makes the chunk no longer the last message.
	// `Task.say()` only continues a partial in place while it IS the last
	// message, so the completed output is appended under a NEW ts and the chunk
	// is abandoned as a forever-partial. Keying by ts alone therefore renders
	// two `Bash` rows per command, the first holding a single line of output,
	// and the abandoned partial also pins the rest of the turn in the dynamic
	// tail (`getStaticCount` rule 4).
	//
	// The pairing is by execution, not by text: `Terminal.compressTerminalOutput`
	// can drop the middle of a long output, so the completed text is not
	// guaranteed to start with the chunk the way a restarted answer stream is.
	//
	// Guarded like the answer merge above, plus the resume case: while the turn
	// is loading a partial row is never promoted, and a resumed task replays
	// its whole history inside one synchronous loop, so in both windows the row
	// is still re-renderable. Outside them the delivery falls through and
	// renders on its own rather than being written into a row that ink has
	// already printed into scrollback.
	if (say === "command_output" && !existing && r.commandRowId && r.commandRowId !== messageId) {
		if (r.isLoading || r.isResumingTask) {
			const row = r.findMessage(r.commandRowId)

			if (row) {
				r.mergeInto(rawMessageId, row.id)
				messageId = row.id
				existing = row
			}
		}
	}

	const isFinalizingExisting = !partial && existing?.partial === true

	// A partial delivery for a message we already rendered as complete is
	// stale: the core keeps the abandoned partial in `clineMessages` forever
	// (see the orphan comment above) and every `state` push replays the whole
	// array, so this delivery arrives again and again long after we finalized
	// the message. Applying it would flip the message back to `partial: true`,
	// which pins it and everything after it in the height-clamped dynamic tail.
	if (partial && existing && existing.partial !== true) {
		return
	}

	// Drop a repeated delivery of a message we already rendered, UNLESS it
	// finalizes a still-partial copy. Keeping the guard for already final
	// copies matters because every `state` push replays the whole clineMessages
	// array through here.
	if (r.hasSeen(messageId) && !partial && !isFinalizingExisting) {
		// Still record it as the newest text of its class. The replay walks the
		// array in order, so without this an orphan partial earlier in the array
		// would leave the marker pointing at its stale text and the next
		// identical delivery would no longer be recognised as a duplicate (it
		// would render a second copy of the answer).
		if (streamClass) {
			r.lastStreamed[streamClass] = { id: messageId, text }
		}

		return
	}

	let role: TUIMessage["role"] = "assistant"
	let content = text
	let toolName: string | undefined
	let toolData: ToolData | undefined

	if (say === "api_req_retry_delayed") {
		role = "system"
		content = describeApiRetry(text)
	} else if (say === "command_output") {
		role = "tool"
		toolName = "execute_command"
		toolData = {
			tool: "execute_command",
			command: r.pendingCommand || undefined,
			output: text,
		}
		// This delivery owns the execution's row from here on, whether it
		// created the row or was routed into it above.
		r.commandRowId = messageId
	} else if (say === "mcp_server_response") {
		const mcp = r.pendingMcp
		role = "tool"
		toolName = "use_mcp_server"
		toolData = {
			tool: "use_mcp_server",
			path: mcp ? `${mcp.serverName} › ${mcp.toolName ?? mcp.uri ?? ""}` : undefined,
			content: text,
		}
	} else if (say === "tool") {
		// A tool reporting what it did (ReadArtifactTool, SearchTaskHistoryTool;
		// old histories also carry runSlashCommand): a tool payload, drawn as the
		// tool row the webview draws for it (SayToolRows.tsx), never as its JSON.
		// A text that does not parse yet is a payload still streaming; like the
		// webview, draw nothing for it until it does.
		const payload = parseToolPayloadText(text)
		if (!payload) {
			return
		}
		role = "tool"
		toolData = extractToolData(payload)
		toolName = toolData.tool
	} else if (say === "reasoning") {
		role = "thinking"
	}

	// Deduplicate an answer repeated under a new ts with identical text. Models
	// (GLM especially) repeat the whole answer inside attempt_completion's
	// result, so the core emits say:text and then say:completion_result with
	// byte-identical text and both would render as an assistant bullet. Unlike
	// the merge above this also fires when the message we already rendered is
	// complete, and it never needs the loading guard: the text is identical, so
	// nothing can be lost by dropping the repeat, even if the original is
	// already in scrollback. A same-ts finalization is not a repeat: it is the
	// completion of the very message it repeats, so it falls through.
	const repeated = streamed && streamed.id !== messageId ? r.findMessage(streamed.id) : undefined

	if (
		streamClass === "answer" &&
		streamed &&
		!partial &&
		!isFinalizingExisting &&
		streamed.text === text &&
		text !== ""
	) {
		r.markSeen(messageId)

		// The repeat carries the COMPLETE text, so it is also the finalization
		// the core could not apply in place. Re-adding the row (rather than
		// updating its content) also drops any partial chunk still queued in the
		// store's 150 ms debounce, which would otherwise flip the message back to
		// partial a moment later.
		if (repeated?.partial === true) {
			r.addMessage({ ...repeated, content: text, partial: false })
		}

		// The marker keeps pointing at the message on screen, not at the
		// delivery we just dropped.
		r.lastStreamed.answer = { id: streamed.id, text }
		return
	}

	r.markSeen(messageId)

	// Remember what we actually rendered for this class (partials included),
	// so a later delivery that continues or repeats the same stream under a
	// new ts is recognised instead of rendered twice.
	if (streamClass) {
		r.lastStreamed[streamClass] = { id: messageId, text }
	}

	r.addMessage({
		id: messageId,
		role,
		content: content || "",
		toolName,
		partial,
		originalType: say,
		toolData,
	})
}
