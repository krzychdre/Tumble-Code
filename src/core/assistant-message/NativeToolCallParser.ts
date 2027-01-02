import { parseJSON } from "partial-json"

import { type ToolName, toolNames, type ToolParamName, toolParamNames } from "@tumble-code/types"

import { type ToolUse, type McpToolUse, type NativeToolArgs } from "../../shared/tools"
import { resolveToolAlias } from "../prompts/tools/filter-tools-for-mode"
import { getToolDescriptor } from "../tools/toolDescriptors"
import type {
	ApiStreamToolCallStartChunk,
	ApiStreamToolCallDeltaChunk,
	ApiStreamToolCallEndChunk,
} from "../../api/transform/stream"
import { MCP_TOOL_PREFIX, MCP_TOOL_SEPARATOR, parseMcpToolName, normalizeMcpToolName } from "../../utils/mcp-name"
import { logger } from "../../utils/logging"
import { recoverGluedToolArgs } from "./recoverGluedToolArgs"
import { decodeProseToolArgs } from "./decodeProseToolArgs"

/**
 * Helper type to extract properly typed native arguments for a given tool.
 * Returns the type from NativeToolArgs if the tool is defined there, otherwise never.
 */
type NativeArgsFor<TName extends ToolName> = TName extends keyof NativeToolArgs ? NativeToolArgs[TName] : never

/**
 * Parser for native tool calls (OpenAI-style function calling).
 * Converts native tool call format to ToolUse format for compatibility
 * with existing tool execution infrastructure.
 *
 * For tools with refactored parsers (e.g., read_file), this parser provides
 * typed arguments via nativeArgs. Tool-specific handlers should consume
 * nativeArgs directly rather than relying on synthesized legacy params.
 */
/**
 * Event types returned from raw chunk processing.
 */
export type ToolCallStreamEvent = ApiStreamToolCallStartChunk | ApiStreamToolCallDeltaChunk | ApiStreamToolCallEndChunk

/**
 * Streamed tool arguments are parsed from the start for every preview, so
 * parsing on every chunk is quadratic in the argument size: a 50 KB
 * `write_to_file` in 12,600 chunks parsed about 320 million characters (API P2).
 * Arguments up to this length (paths, commands, queries) are still parsed on
 * every chunk; a parse of them costs microseconds.
 */
export const PARTIAL_ARGS_ALWAYS_PARSE_LENGTH = 4_096

/**
 * Longer arguments (file contents) are parsed for a preview at most once per
 * this interval, which still updates the preview ten times a second. The
 * complete call is always parsed in full by `finalizeStreamingToolCall`.
 */
export const PARTIAL_ARGS_PARSE_INTERVAL_MS = 100

/**
 * Escape raw control characters (U+0000..U+001F) that appear inside JSON string
 * literals. Intended only as a fallback when standard `JSON.parse` throws so
 * valid JSON is never altered.
 */
export function escapeControlCharsInJsonStrings(raw: string): string {
	let result = ""
	let inString = false
	let escaped = false

	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]
		const code = raw.charCodeAt(i)

		if (inString) {
			if (escaped) {
				result += ch
				escaped = false
				continue
			}
			if (ch === "\\") {
				result += ch
				escaped = true
				continue
			}
			if (ch === '"') {
				result += ch
				inString = false
				continue
			}
			if (code < 0x20) {
				if (code === 0x0a) {
					result += "\\n"
				} else if (code === 0x0d) {
					result += "\\r"
				} else if (code === 0x09) {
					result += "\\t"
				} else {
					result += `\\u${code.toString(16).padStart(4, "0")}`
				}
				continue
			}
			result += ch
		} else {
			if (ch === '"') {
				inString = true
			}
			result += ch
		}
	}

	return result
}

const MAX_LOG_PAYLOAD_LENGTH = 500
const MAX_BUFFERED_DELTA_CHARS = 1_048_576

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function truncateForLog(value: string): string {
	return value.length > MAX_LOG_PAYLOAD_LENGTH
		? `${value.slice(0, MAX_LOG_PAYLOAD_LENGTH)}... [truncated ${value.length - MAX_LOG_PAYLOAD_LENGTH} chars]`
		: value
}

function parseJsonWithControlCharFallback(raw: string): unknown {
	try {
		return JSON.parse(raw)
	} catch (firstError) {
		const repaired = escapeControlCharsInJsonStrings(raw)
		if (repaired === raw) {
			throw firstError
		}
		return JSON.parse(repaired)
	}
}

/**
 * Parser for native tool calls (OpenAI-style function calling).
 * Converts native tool call format to ToolUse format for compatibility
 * with existing tool execution infrastructure.
 *
 * For tools with refactored parsers (e.g., read_file), this parser provides
 * typed arguments via nativeArgs. Tool-specific handlers should consume
 * nativeArgs directly rather than relying on synthesized legacy params.
 *
 * This class also handles raw tool call chunk processing, converting
 * provider-level raw chunks into start/delta/end events.
 */

export class NativeToolCallParser {
	// Streaming state management for argument accumulation (keyed by tool call id)
	// Note: name is string to accommodate dynamic MCP tools (mcp--serverName--toolName)
	private streamingToolCalls = new Map<
		string,
		{
			id: string
			name: string
			argumentsAccumulator: string
			/** When the accumulated arguments were last parsed for a preview (API P2). */
			lastPartialParseAt?: number
		}
	>()

	// Raw chunk tracking state (keyed by index from API stream)
	private rawChunkTracker = new Map<
		number,
		{
			id: string
			name: string
			hasStarted: boolean
			deltaBuffer: string[]
			deltaBufferLength: number
			deltaBufferOverflowed: boolean
		}
	>()

	/**
	 * Process a raw tool call chunk from the API stream.
	 * Handles tracking, buffering, and emits start/delta/end events.
	 *
	 * This is the entry point for providers that emit tool_call_partial chunks.
	 * Returns an array of events to be processed by the consumer.
	 */
	public processRawChunk(chunk: {
		index: number
		id?: string
		name?: string
		arguments?: string
	}): ToolCallStreamEvent[] {
		const events: ToolCallStreamEvent[] = []
		const { index, id, name, arguments: args } = chunk

		let tracked = this.rawChunkTracker.get(index)

		// TE-5: Initialize tracking when ANY of id/name/arguments is present.
		// Weak models sometimes emit the first chunk without an id (or with an
		// empty id), sending name+arguments first and the real id in a later
		// chunk — or never. Previously tracking was initialized ONLY when a
		// non-empty id arrived, so pre-id chunks (including their arguments
		// delta) were silently dropped and the tool call never assembled.
		if (!tracked && (id || name || args)) {
			tracked = {
				id: id || `synthetic-tool-call-${index}`,
				name: name || "",
				hasStarted: false,
				deltaBuffer: [],
				deltaBufferLength: 0,
				deltaBufferOverflowed: false,
			}
			this.rawChunkTracker.set(index, tracked)
		}

		if (!tracked) {
			return events
		}

		// TE-5: If a real id arrives in a later chunk for an index that was
		// initialized with a synthetic id, adopt the real id ONLY IF the
		// tool_call_start event hasn't been emitted yet (hasStarted is false).
		// Once started with the synthetic id, downstream state
		// (streamingToolCallIndices in TaskStreamProcessor, the ToolUse.id on
		// the assistant message content) is keyed by that synthetic id —
		// switching ids mid-flight would orphan that state.
		if (id && tracked.id.startsWith("synthetic-tool-call-") && !tracked.hasStarted) {
			tracked.id = id
		}

		// Update name if present in chunk and not yet set
		if (name) {
			tracked.name = name
		}

		// Emit start event when we have the name
		if (!tracked.hasStarted && tracked.name) {
			events.push({
				type: "tool_call_start",
				id: tracked.id,
				name: tracked.name,
			})
			tracked.hasStarted = true

			// Flush buffered deltas
			for (const bufferedDelta of tracked.deltaBuffer) {
				events.push({
					type: "tool_call_delta",
					id: tracked.id,
					delta: bufferedDelta,
				})
			}
			tracked.deltaBuffer = []
			tracked.deltaBufferLength = 0
		}

		// Emit delta event for argument chunks
		if (args) {
			if (tracked.hasStarted) {
				events.push({
					type: "tool_call_delta",
					id: tracked.id,
					delta: args,
				})
			} else if (
				!tracked.deltaBufferOverflowed &&
				tracked.deltaBufferLength + args.length <= MAX_BUFFERED_DELTA_CHARS
			) {
				tracked.deltaBuffer.push(args)
				tracked.deltaBufferLength += args.length
			} else if (!tracked.deltaBufferOverflowed) {
				tracked.deltaBufferOverflowed = true
				logger.warn(
					`[NativeToolCallParser] Dropping buffered argument deltas for index ${index}: exceeded ${MAX_BUFFERED_DELTA_CHARS} chars before tool name arrived`,
				)
			}
		}

		return events
	}

	/**
	 * Process stream finish reason.
	 * For ANY non-empty finish reason, flushes all STARTED tool calls (emits
	 * tool_call_end for each and clears their tracker entries). This handles
	 * weak/local OpenAI-compatible servers that return finish_reason "stop"
	 * or other values even after emitting tool_calls deltas.
	 *
	 * Tool calls that never started (no name received) are not flushed here,
	 * consistent with finalizeRawChunks behavior.
	 *
	 * If arguments were truncated, finalizeStreamingToolCall already returns
	 * null on malformed JSON and TaskStreamProcessor short-circuits with a
	 * structured error tool_result — that's the designed fail-safe.
	 */
	public processFinishReason(finishReason: string | null | undefined): ToolCallStreamEvent[] {
		const events: ToolCallStreamEvent[] = []

		if (finishReason && this.rawChunkTracker.size > 0) {
			for (const [, tracked] of this.rawChunkTracker.entries()) {
				if (tracked.hasStarted) {
					events.push({
						type: "tool_call_end",
						id: tracked.id,
					})
				}
			}
			// Clear all tracker entries after flushing, so finalizeRawChunks
			// does not produce duplicate tool_call_end events
			this.rawChunkTracker.clear()
		}

		return events
	}

	/**
	 * Finalize any remaining tool calls that weren't explicitly ended.
	 * Should be called at the end of stream processing.
	 */
	public finalizeRawChunks(): ToolCallStreamEvent[] {
		const events: ToolCallStreamEvent[] = []

		if (this.rawChunkTracker.size > 0) {
			for (const [, tracked] of this.rawChunkTracker.entries()) {
				if (tracked.hasStarted) {
					events.push({
						type: "tool_call_end",
						id: tracked.id,
					})
				}
			}
			this.rawChunkTracker.clear()
		}

		return events
	}

	/**
	 * Clear all raw chunk tracking state.
	 * Should be called when a new API request starts.
	 */
	public clearRawChunkState(): void {
		this.rawChunkTracker.clear()
	}

	/**
	 * Start streaming a new tool call.
	 * Initializes tracking for incremental argument parsing.
	 * Accepts string to support both ToolName and dynamic MCP tools (mcp--serverName--toolName).
	 */
	public startStreamingToolCall(id: string, name: string): void {
		this.streamingToolCalls.set(id, {
			id,
			name,
			argumentsAccumulator: "",
		})
	}

	/**
	 * Clear all streaming tool call state.
	 * Should be called when a new API request starts to prevent memory leaks
	 * from interrupted streams.
	 */
	public clearAllStreamingToolCalls(): void {
		this.streamingToolCalls.clear()
	}

	/**
	 * Process a chunk of JSON arguments for a streaming tool call.
	 * Uses partial-json-parser to extract values from incomplete JSON immediately.
	 * Returns a partial ToolUse with currently parsed parameters.
	 */
	public processStreamingChunk(id: string, chunk: string): ToolUse | null {
		const toolCall = this.streamingToolCalls.get(id)
		if (!toolCall) {
			return null
		}

		// Accumulate the JSON string
		toolCall.argumentsAccumulator += chunk

		// For dynamic MCP tools, we don't return partial updates - wait for final
		const mcpPrefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR
		if (toolCall.name.startsWith(mcpPrefix)) {
			return null
		}

		// Large arguments only feed a preview: parse them at most once per interval.
		const now = Date.now()
		if (
			toolCall.argumentsAccumulator.length > PARTIAL_ARGS_ALWAYS_PARSE_LENGTH &&
			toolCall.lastPartialParseAt !== undefined &&
			now - toolCall.lastPartialParseAt < PARTIAL_ARGS_PARSE_INTERVAL_MS
		) {
			return null
		}
		toolCall.lastPartialParseAt = now

		// Parse whatever we can from the incomplete JSON!
		// partial-json-parser extracts partial values (strings, arrays, objects) immediately
		try {
			const partialArgs = parseJSON(toolCall.argumentsAccumulator)

			// Resolve tool alias to canonical name
			const resolvedName = resolveToolAlias(toolCall.name) as ToolName
			// Preserve original name if it differs from resolved (i.e., it was an alias)
			const originalName = toolCall.name !== resolvedName ? toolCall.name : undefined

			// Create partial ToolUse with extracted values
			return NativeToolCallParser.createPartialToolUse(
				toolCall.id,
				resolvedName,
				partialArgs || {},
				true, // partial
				originalName,
			)
		} catch {
			// Even partial-json-parser can fail on severely malformed JSON
			// Return null and wait for next chunk
			return null
		}
	}

	/**
	 * The name and the arguments of a streaming tool call exactly as streamed so far, before
	 * any parsing. Read by the error reports, which need the raw text of a call that later
	 * fails to parse.
	 */
	public getStreamingToolCallRaw(id: string): { name: string; arguments: string } | undefined {
		const toolCall = this.streamingToolCalls.get(id)
		return toolCall ? { name: toolCall.name, arguments: toolCall.argumentsAccumulator } : undefined
	}

	/**
	 * Finalize a streaming tool call.
	 * Parses the complete JSON and returns the final ToolUse or McpToolUse.
	 */
	public finalizeStreamingToolCall(id: string): ToolUse | McpToolUse | null {
		const toolCall = this.streamingToolCalls.get(id)
		if (!toolCall) {
			return null
		}

		// Parse the complete accumulated JSON
		// Cast to any for the name since parseToolCall handles both ToolName and dynamic MCP tools
		const finalToolUse = NativeToolCallParser.parseToolCall({
			id: toolCall.id,
			name: toolCall.name as ToolName,
			arguments: toolCall.argumentsAccumulator,
		})

		// Clean up streaming state
		this.streamingToolCalls.delete(id)

		return finalToolUse
	}

	/**
	 * Create a partial ToolUse from currently parsed arguments.
	 * Used during streaming to show progress.
	 * @param originalName - The original tool name as called by the model (if different from canonical name)
	 */
	private static createPartialToolUse(
		id: string,
		name: ToolName,
		partialArgs: Record<string, any>,
		partial: boolean,
		originalName?: string,
	): ToolUse | null {
		// Streamed prose shows real letters too, not only the final call.
		partialArgs = decodeProseToolArgs(name, partialArgs)

		// Build stringified params for display/partial-progress UI.
		// NOTE: For streaming partial updates, we MUST populate params even for complex types
		// because tool.handlePartial() methods rely on params to show UI updates.
		const params: Partial<Record<ToolParamName, string>> = {}

		for (const [key, value] of Object.entries(partialArgs)) {
			if (toolParamNames.includes(key as ToolParamName)) {
				params[key as ToolParamName] = typeof value === "string" ? value : JSON.stringify(value)
			}
		}

		// Build partial nativeArgs from what has arrived so far (the row's parseArgs).
		// A name without a row (a custom or hallucinated tool) gets none.
		const parsed = getToolDescriptor(name)?.parseArgs(partialArgs, { partial })
		const nativeArgs = parsed?.nativeArgs as ToolUse["nativeArgs"]
		const usedLegacyFormat = parsed?.usedLegacyFormat === true

		const result: ToolUse = {
			type: "tool_use" as const,
			name,
			params,
			partial,
			nativeArgs,
		}

		// Preserve original name for API history when an alias was used
		if (originalName) {
			result.originalName = originalName
		}

		// Track legacy format usage for telemetry
		if (usedLegacyFormat) {
			result.usedLegacyFormat = true
		}

		return result
	}

	/**
	 * Convert a native tool call chunk to a ToolUse object.
	 *
	 * @param toolCall - The native tool call from the API stream
	 * @returns A properly typed ToolUse object
	 */
	public static parseToolCall<TName extends ToolName>(toolCall: {
		id: string
		name: TName
		arguments: string
	}): ToolUse<TName> | McpToolUse | null {
		// Check if this is a dynamic MCP tool (mcp--serverName--toolName)
		// Also handle models that output underscores instead of hyphens (mcp__serverName__toolName)
		const mcpPrefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR

		if (typeof toolCall.name === "string") {
			// Normalize the tool name to handle models that output underscores instead of hyphens
			const normalizedName = normalizeMcpToolName(toolCall.name)
			if (normalizedName.startsWith(mcpPrefix)) {
				// Pass the original tool call but with normalized name for parsing
				return this.parseDynamicMcpTool({ ...toolCall, name: normalizedName })
			}
		}

		// Resolve tool alias to canonical name
		const resolvedName = resolveToolAlias(toolCall.name as string) as TName

		// Validate tool name (after alias resolution).
		if (!toolNames.includes(resolvedName as ToolName)) {
			logger.error(`Invalid tool name: ${toolCall.name} (resolved: ${resolvedName})`)
			logger.error(`Valid tool names:`, toolNames)
			return null
		}

		try {
			// Parse the arguments JSON string, then put back an argument a GLM server glued
			// onto the previous one, before any required-parameter check sees the call.
			const parsedArgs = toolCall.arguments === "" ? {} : parseJsonWithControlCharFallback(toolCall.arguments)
			if (!isPlainObject(parsedArgs)) {
				throw new Error(
					`[NativeToolCallParser] Invalid arguments for tool '${resolvedName}': expected a JSON object.`,
				)
			}
			const recoveredArgs = recoverGluedToolArgs(resolvedName, parsedArgs) as Record<string, unknown>
			if (recoveredArgs !== parsedArgs) {
				logger.warn(`Recovered tool arguments glued onto another argument for tool '${resolvedName}'`)
			}
			// Prose arguments lose literal \uXXXX escapes here, so the chat and the
			// API history (built from nativeArgs) both hold the real letters.
			const args = decodeProseToolArgs(resolvedName, recoveredArgs)

			// Build stringified params for display/logging.
			// Tool execution MUST use nativeArgs (typed) and does not support legacy fallbacks.
			const params: Partial<Record<ToolParamName, string>> = {}

			for (const [key, value] of Object.entries(args)) {
				// Validate parameter name
				if (!toolParamNames.includes(key as ToolParamName)) {
					logger.warn(`Unknown parameter '${key}' for tool '${resolvedName}'`)
					logger.warn(`Valid param names:`, toolParamNames)
					continue
				}

				// Convert to string for legacy params format
				const stringValue = typeof value === "string" ? value : JSON.stringify(value)
				params[key as ToolParamName] = stringValue
			}

			// Build typed nativeArgs for tool execution with the row's parseArgs. It returns
			// none when a required parameter is missing, and the call is rejected below.
			const parsed = getToolDescriptor(resolvedName)?.parseArgs(args, { partial: false })
			const nativeArgs = parsed?.nativeArgs as NativeArgsFor<TName> | undefined
			const usedLegacyFormat = parsed?.usedLegacyFormat === true

			// Native-only: core tools must always have typed nativeArgs.
			// If we couldn't construct it, the model produced an invalid tool call payload.
			if (!nativeArgs) {
				throw new Error(
					`[NativeToolCallParser] Invalid arguments for tool '${resolvedName}'. ` +
						`Native tool calls require a valid JSON payload matching the tool schema. ` +
						`Received: ${truncateForLog(JSON.stringify(args))}`,
				)
			}

			const result: ToolUse<TName> = {
				type: "tool_use" as const,
				name: resolvedName,
				params,
				partial: false, // Native tool calls are always complete when yielded
				nativeArgs,
			}

			// Preserve original name for API history when an alias was used
			if (toolCall.name !== resolvedName) {
				result.originalName = toolCall.name
			}

			// Track legacy format usage for telemetry
			if (usedLegacyFormat) {
				result.usedLegacyFormat = true
			}

			return result
		} catch (error) {
			logger.error(
				`Failed to parse tool call arguments: ${error instanceof Error ? error.message : String(error)}`,
			)

			logger.error(`Tool call: ${truncateForLog(JSON.stringify(toolCall, null, 2))}`)
			return null
		}
	}

	/**
	 * Parse dynamic MCP tools (named mcp--serverName--toolName).
	 * These are generated dynamically by getMcpServerTools() and are returned
	 * as McpToolUse objects that preserve the original tool name.
	 */
	public static parseDynamicMcpTool(toolCall: { id: string; name: string; arguments: string }): McpToolUse | null {
		try {
			// Parse the arguments - these are the actual tool arguments passed directly
			const parsedArgs = parseJsonWithControlCharFallback(toolCall.arguments || "{}")
			if (!isPlainObject(parsedArgs)) {
				logger.error(`Invalid arguments for dynamic MCP tool '${toolCall.name}': expected a JSON object`)
				return null
			}
			const args = parsedArgs

			// Normalize the tool name to handle models that output underscores instead of hyphens
			// e.g., mcp__serverName__toolName -> mcp--serverName--toolName
			const normalizedName = normalizeMcpToolName(toolCall.name)

			// Extract server_name and tool_name from the tool name itself
			// Format: mcp--serverName--toolName (using -- separator)
			const parsed = parseMcpToolName(normalizedName)
			if (!parsed) {
				logger.error(`Invalid dynamic MCP tool name format: ${toolCall.name} (normalized: ${normalizedName})`)
				return null
			}

			const { serverName, toolName } = parsed

			const result: McpToolUse = {
				type: "mcp_tool_use" as const,
				id: toolCall.id,
				// Keep the original tool name (e.g., "mcp--serverName--toolName") for API history
				name: toolCall.name,
				serverName,
				toolName,
				arguments: args,
				partial: false,
			}

			return result
		} catch (error) {
			logger.error(`Failed to parse dynamic MCP tool:`, error)
			return null
		}
	}
}
