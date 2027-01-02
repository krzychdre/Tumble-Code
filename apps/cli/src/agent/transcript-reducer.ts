/**
 * Transcript reducer: how the TUI reads the extension's messages.
 *
 * This is the rows stage of that reading: it takes the deliveries of each
 * extension message (`deliveriesOf`, transcript-deliveries.ts, the stage the
 * JSON output reads too) and decides per delivery with the transcript it
 * shows, so it gets every delivery, replays included (see `reduceSay`).
 *
 * A pure function of (bookkeeping, what the transcript shows now, one
 * extension message) that returns the new bookkeeping plus the ordered list
 * of changes to apply to the transcript. It holds no React and no store, so
 * the same reading can be driven by the TUI hook today and by the client
 * later (CLI-9 step 3).
 *
 * The changes are returned rather than applied because the TUI store gives
 * some of them extra meaning (a partial update of an existing message is
 * debounced for 150 ms, going idle flushes that queue, a step start never
 * moves back), and the caller must keep applying them through the store's own
 * actions, in this order.
 */

import type { ClineMessage, ExtensionMessage, IndexingStatus } from "@tumble-code/types"
import { consolidateApiRequests, consolidateCommands, consolidateTokenUsage } from "@tumble-code/core/cli"

import type { TaskHistoryItem } from "../ui/types.js"
import type { FileResult, ModeResult, SlashCommandResult } from "../ui/components/autocomplete/index.js"
import { mcpServersFromMessage } from "../lib/utils/mcp-status.js"
import { deliveriesOf } from "./transcript-deliveries.js"
import {
	applyAddMessage,
	createTranscriptCursor,
	Reduction,
	resetTranscriptCursor,
	type RouterModelsUpdate,
	type TranscriptCursor,
	type TranscriptEffect,
	type TranscriptReduceOptions,
	type TranscriptReduction,
	type TranscriptView,
} from "./streamMerge.js"
import { reduceSay } from "./reduceSay.js"
import { reduceAsk } from "./reduceAsk.js"

export {
	applyAddMessage,
	createTranscriptCursor,
	resetTranscriptCursor,
	type RouterModelsUpdate,
	type TranscriptCursor,
	type TranscriptEffect,
	type TranscriptReduceOptions,
	type TranscriptReduction,
	type TranscriptView,
}

/** `isLast`: the message is the last one of the transcript it arrived in (see `Delivery`). */
function reduceClineMessage(r: Reduction, message: ClineMessage, isLast: boolean): void {
	const text = message.text || ""
	const partial = message.partial || false

	if (message.type === "say" && message.say) {
		reduceSay(r, message.ts, message.say, text, partial)
	} else if (message.type === "ask" && message.ask) {
		reduceAsk(r, message.ts, message.ask, text, partial, isLast, message.isAnswered === true)
	}
}

/**
 * Read one extension message.
 *
 * Handles the "state" push (mode, provider settings, history and the whole
 * clineMessages array), a single "messageUpdated", and the non-transcript
 * messages the TUI keeps (file search results, commands, modes, provider
 * models, MCP servers).
 */
export function reduceExtensionMessage(
	cursor: TranscriptCursor,
	view: TranscriptView,
	message: ExtensionMessage,
	options: TranscriptReduceOptions,
): TranscriptReduction {
	const r = new Reduction(cursor, view, options)

	const mcpServers = mcpServersFromMessage(message)

	if (mcpServers) {
		r.emit({ type: "setMcpServers", servers: mcpServers })
	}

	if (message.type === "state") {
		const state = message.state

		if (!state) {
			return r.finish()
		}

		if (state.mode) {
			r.emit({ type: "setCurrentMode", mode: state.mode })
		}

		// Only full pushes carry cloudIsAuthenticated; a single-field push
		// (storageErrorMessage) must not reset the footer's cloud status. An
		// extension without remoteControlStatus has no bridge to report.
		if (typeof state.cloudIsAuthenticated === "boolean") {
			r.emit({
				type: "setCloudStatus",
				status: { signedIn: state.cloudIsAuthenticated, remoteControl: state.remoteControlStatus ?? "off" },
			})
		}

		// The provider settings the extension runs with now; a mode switch can
		// change them (each mode runs its own profile).
		if (state.apiConfiguration) {
			r.emit({ type: "setApiConfiguration", config: state.apiConfiguration })
		}

		// Only full pushes carry the profiles.
		if (state.listApiConfigMeta) {
			const { listApiConfigMeta, currentApiConfigName, modeApiConfigs } = state
			r.emit({ type: "setProfiles", profiles: { listApiConfigMeta, currentApiConfigName, modeApiConfigs } })
		}

		if (state.taskHistory && Array.isArray(state.taskHistory)) {
			r.emit({ type: "setTaskHistory", history: state.taskHistory as TaskHistoryItem[] })
		}

		if (Array.isArray(state.messageQueue)) {
			r.emit({ type: "setMessageQueue", queue: state.messageQueue })
		}

		const clineMessages = state.clineMessages

		if (clineMessages) {
			for (const delivery of deliveriesOf(message)) {
				reduceClineMessage(r, delivery.message, delivery.isLast)
			}

			// Token usage from clineMessages, skipping the first message (the
			// task prompt) as the webview does.
			if (clineMessages.length > 1) {
				const processed = consolidateApiRequests(consolidateCommands(clineMessages.slice(1) as ClineMessage[]))
				r.emit({ type: "setTokenUsage", usage: consolidateTokenUsage(processed) })
			}
		}

		// Clear the resuming flag even if no resume_task ask arrived.
		if (r.isResumingTask) {
			r.setIsResumingTask(false)
		}
	} else if (message.type === "messageUpdated") {
		for (const delivery of deliveriesOf(message)) {
			reduceClineMessage(r, delivery.message, delivery.isLast)
		}
	} else if (message.type === "fileSearchResults") {
		r.emit({ type: "setFileSearchResults", results: (message.results as FileResult[]) || [] })
	} else if (message.type === "commands") {
		r.emit({ type: "setAllSlashCommands", commands: (message.commands as SlashCommandResult[]) || [] })
	} else if (message.type === "modes") {
		r.emit({ type: "setAvailableModes", modes: (message.modes as ModeResult[]) || [] })
	} else if (message.type === "indexingStatusUpdate") {
		r.emit({ type: "setCodeIndexStatus", status: message.values as IndexingStatus })
	} else if (message.type === "providerModels") {
		// The request/response `providerModels` protocol (see webview-ui
		// ApiOptions.tsx + useProviderModels): each result carries a `sourceId`
		// (the provider name for router-style sources) and a `models` map. Fold
		// it into `routerModels` so `getContextWindow` and any dynamic-model UI
		// keep working.
		const result = message.modelSourceResult
		if (result?.sourceId && result.models) {
			r.emit({ type: "setRouterModels", models: { [result.sourceId]: result.models } })
		}
	}

	return r.finish()
}
