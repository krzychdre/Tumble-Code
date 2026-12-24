import { ARTIFACT_SPILL_DEFAULTS, PROTOCOL_TOOL_NAMES } from "@tumble-code/types"

import { toolNamesWhere } from "../tools/toolDescriptors"

import type { ArtifactStore, SavedArtifact } from "./ArtifactStore"
import { logger } from "../../utils/logging"

/**
 * Marker that opens the notice of a spilled tool result.
 *
 * Exported so later context passes can recognise a spilled result and keep the
 * line that carries the artifact id (see `microcompactToolResults`): clearing
 * it would strand the artifact with no way for the model to name it.
 */
export const SPILL_NOTICE_PREFIX = "[Tool result:"

/**
 * Marker that opens the notice of a tool result PRUNED under context pressure
 * (`src/core/condense/toolResultPruner.ts`).
 *
 * It lives here, beside the spill prefix, because the two are one vocabulary:
 * both notices are the only place an artifact id survives, and every later pass
 * has to recognise both. Keeping them together is also what lets this module
 * stay a leaf: the pruner imports the prefix, instead of this module importing
 * the pruner and closing a cycle.
 */
export const PRUNE_NOTICE_PREFIX = "[Pruned "

/** Opens the notice of a result cut to the inline budget because its artifact could not be saved. */
const UNSAVED_CUT_NOTICE_PREFIX = "[Tool result cut:"

/** How to get the rest of a result that was cut in place. */
const GENERIC_COMPACT_HINT = "Ask for a narrower result if you need the rest."

/**
 * Byte allowance reserved for the notice line when judging whether a spill is
 * worth it. The real notice is a fixed sentence plus a fixed-width artifact id,
 * so a constant is accurate to within a few bytes.
 */
const SPILL_NOTICE_BYTES = 200

/**
 * Tools whose results never spill.
 *
 * Three reasons, and they are different:
 *
 * 1. `PROTOCOL_TOOL_NAMES` (`@tumble-code/types`): the result is protocol or
 *    instructions the task machinery or the next turn consumes, so a preview
 *    changes behaviour instead of saving context. Shared with microcompact's
 *    never-clear set so the two policies cannot drift apart.
 * 2. `read_file`: its schema promises whole-file reads (up to its own line cap)
 *    and tells the model not to re-read what it already has. Cutting a file to a
 *    120-line preview would break that contract, and read_file caps
 *    itself (`READ_MAX_CHARS`) with a notice that gives the call to read on.
 * 3. Tools that already window or resolve their own output: `read_artifact`
 *    (offset/limit/search - spilling a window into a new artifact would make the
 *    model chase its own tail) and `access_mcp_resource` (a resource the model
 *    asked for by URI, usually a schema or document it needs whole).
 * 4. `search_task_history` for the same reason as `read_artifact`, plus a
 *    sharper one: it SEARCHES the artifact directory. Spilling its result would
 *    write an artifact that the next search then finds, so the tool would start
 *    returning its own past output instead of the conversation. It caps itself
 *    (50 hits of at most 800 bytes) and, being on this list, the WS-C pruner
 *    leaves it alone too.
 */
export const SPILL_BYPASS_TOOLS: ReadonlySet<string> = new Set<string>([
	...PROTOCOL_TOOL_NAMES,
	// Reasons 2 to 4: the `spillExempt` column of the tool descriptor table
	// (`src/core/tools/toolDescriptors.ts`), which also covers `read_command_output`,
	// the deprecated alias of read_artifact that replayed histories still carry.
	...toolNamesWhere((tool) => tool.spillExempt),
])

/**
 * Everything the policy needs to spill: where to write and how much may stay
 * inline. Assembled by `ensureToolResultSpill`; `store` is undefined while the
 * task's artifact store cannot be opened.
 */
export interface ToolResultSpillContext {
	store: ArtifactStore | undefined
	maxInlineBytes: number
	headLines?: number
	tailLines?: number
	/** Injectable clock, for deterministic tests. */
	now?: () => number
}

export interface SpillOutcome {
	/** Text that should go into the conversation. */
	text: string
	/** Set when the text was replaced by a preview that cites a saved artifact. */
	artifactId?: string
	/** Where that artifact was saved. */
	artifactPath?: string
	/** Byte size of the original text when it was spilled. */
	originalBytes?: number
}

/**
 * Formats a byte count the way an artifact notice quotes it.
 *
 * Exported so the spill notice and the prune notice cannot drift into two
 * different roundings of the same number.
 */
export function formatArtifactKb(bytes: number): string {
	return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/**
 * Slices a string down to at most `maxBytes` UTF-8 bytes, keeping whole
 * characters, counting from the start.
 */
function sliceHeadBytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) {
		return text
	}

	let bytes = 0
	let index = 0

	while (index < text.length) {
		const charBytes = Buffer.byteLength(text[index], "utf8")
		if (bytes + charBytes > maxBytes) {
			break
		}
		bytes += charBytes
		index++
	}

	return text.slice(0, index)
}

/**
 * Slices a string down to at most `maxBytes` UTF-8 bytes, counting from the end.
 */
function sliceTailBytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) {
		return text
	}

	let bytes = 0
	let index = text.length - 1

	while (index >= 0) {
		const charBytes = Buffer.byteLength(text[index], "utf8")
		if (bytes + charBytes > maxBytes) {
			break
		}
		bytes += charBytes
		index--
	}

	return text.slice(index + 1)
}

/**
 * Builds the head/tail preview body for a spilled result.
 *
 * Line-based first (a model reads lines, not bytes), then clamped by bytes so a
 * single enormous line - minified bundles, base64 blobs, one-line JSON - cannot
 * smuggle the whole payload back into the context.
 */
export function buildSpillPreview(
	text: string,
	headLines: number,
	tailLines: number,
	maxBytes: number,
): { body: string; headLines: number; tailLines: number } {
	const lines = text.split("\n")

	if (lines.length <= headLines + tailLines) {
		// Not enough lines to drop a middle: clamp by bytes instead so the
		// preview is still smaller than the inline budget.
		const half = Math.max(1, Math.floor(maxBytes / 2))
		const head = sliceHeadBytes(text, half)
		const tail = sliceTailBytes(text.slice(head.length), half)
		return {
			body: tail ? `${head}\n...\n${tail}` : head,
			headLines: head.split("\n").length,
			tailLines: tail ? tail.split("\n").length : 0,
		}
	}

	const half = Math.max(1, Math.floor(maxBytes / 2))
	const head = sliceHeadBytes(lines.slice(0, headLines).join("\n"), half)
	const tail = sliceTailBytes(lines.slice(-tailLines).join("\n"), half)

	// Report what the preview actually carries: byte clamping may have cut the
	// head or tail short, and a notice that lies is worse than no notice.
	return {
		body: `${head}\n...\n${tail}`,
		headLines: head === "" ? 0 : head.split("\n").length,
		tailLines: tail === "" ? 0 : tail.split("\n").length,
	}
}

/**
 * Applies the tool-result spill policy to one tool result.
 *
 * When `text` is larger than the inline budget and the tool is not on the
 * bypass list, the full text is written to a `tool` artifact and the returned
 * text becomes a notice plus a head/tail preview that quotes the artifact id.
 *
 * Without a store, or when the write fails, the same preview stays with a note
 * that the rest could not be saved: the result is still cut to the budget, and
 * no preview ever cites an artifact that is not on disk. The write is
 * asynchronous, and the returned text cites the artifact only once the file is
 * on disk.
 *
 * It also has to be worth it: a text with few lines is clamped by bytes, so its
 * preview can approach the whole inline budget. Paying a disk write and a lost
 * middle to shave a fifth off a result is a bad trade, so the spill only happens
 * when the replacement is at most half the size of the original.
 *
 * @param text - The tool result text as it would go into the conversation.
 * @param toolName - Canonical tool name, used for the bypass list.
 * @param context - Store plus limits; `undefined` (not prepared yet) disables the policy.
 */
export async function applyToolResultSpill(
	text: string,
	toolName: string | undefined,
	context: ToolResultSpillContext | undefined,
): Promise<SpillOutcome> {
	if (!context || !text) {
		return { text }
	}

	if (toolName && SPILL_BYPASS_TOOLS.has(toolName)) {
		return { text }
	}

	const bytes = Buffer.byteLength(text, "utf8")

	if (bytes <= context.maxInlineBytes) {
		return { text }
	}

	const headLines = context.headLines ?? ARTIFACT_SPILL_DEFAULTS.PREVIEW_HEAD_LINES
	const tailLines = context.tailLines ?? ARTIFACT_SPILL_DEFAULTS.PREVIEW_TAIL_LINES

	// Build the preview first: if it does not save at least half the bytes the
	// whole exercise is pure cost, and no artifact is written at all.
	const preview = buildSpillPreview(text, headLines, tailLines, context.maxInlineBytes)
	const replacementBytes = Buffer.byteLength(preview.body, "utf8") + SPILL_NOTICE_BYTES

	if (replacementBytes * 2 > bytes) {
		return { text }
	}

	const unsaved = () => {
		const notice =
			`${UNSAVED_CUT_NOTICE_PREFIX} ${formatArtifactKb(bytes)}, showing first ${preview.headLines} and last ${preview.tailLines} lines. ` +
			`The full output could not be saved, so the rest is gone and cannot be read later. ${GENERIC_COMPACT_HINT}]`
		return { text: `${notice}\n${preview.body}` }
	}

	if (!context.store) {
		return unsaved()
	}

	let saved: SavedArtifact
	try {
		saved = await context.store.save("tool", text, context.now ? context.now() : Date.now())
	} catch (error) {
		logger.warn(`[spillPolicy] Cutting ${bytes} byte ${toolName ?? "tool"} result; artifact write failed:`, error)
		return unsaved()
	}

	const notice =
		`${SPILL_NOTICE_PREFIX} ${formatArtifactKb(bytes)}, showing first ${preview.headLines} and last ${preview.tailLines} lines. ` +
		`Full output saved as artifact "${saved.id}". ` +
		`Use read_artifact (search/offset/limit) to inspect the rest.]`

	return { text: `${notice}\n${preview.body}`, artifactId: saved.id, artifactPath: saved.path, originalBytes: bytes }
}

// --- Compact profile -------------------------------------------------------
//
// The compact profile (small local models, a 40,960-token window) offers no
// read_artifact, so a spilled result would cite an artifact the model has no
// tool for. Under compact a result is cut in place instead, at line boundaries,
// with a note that says how to ask for less.

/** Characters at most an execute_command, search_files or list_files result keeps under the compact profile. */
export const COMPACT_TOOL_RESULT_MAX_CHARS = 6_000

interface CompactCapRule {
	/** Command output keeps its start (exit code, first errors) and its end (summary, last errors). */
	keep: "head" | "headAndTail"
	/** How to get a smaller result, phrased for the tool. */
	hint: string
}

const COMPACT_CAP_RULES: Readonly<Record<string, CompactCapRule>> = {
	execute_command: {
		keep: "headAndTail",
		hint: "Narrow the command, for example filter it through grep or head/tail, or run a more specific command.",
	},
	search_files: {
		keep: "head",
		hint: "Narrow the search with a more specific regex, a deeper path or a file pattern.",
	},
	list_files: {
		keep: "head",
		hint: "List a more specific subdirectory, or list without recursion.",
	},
}

/** Lines from the start of `lines` whose joined length stays within `budget` (at least a slice of the first). */
function takeHeadLines(lines: string[], budget: number): string[] {
	const kept: string[] = []
	let used = 0
	for (const line of lines) {
		const cost = line.length + (kept.length > 0 ? 1 : 0)
		if (used + cost > budget) {
			break
		}
		kept.push(line)
		used += cost
	}
	// A single line longer than the whole budget (minified code, one-line JSON) is cut by characters.
	return kept.length > 0 || lines.length === 0 ? kept : [lines[0].slice(0, Math.max(0, budget))]
}

/** Lines from the end of `lines` whose joined length stays within `budget` (at least a slice of the last). */
function takeTailLines(lines: string[], budget: number): string[] {
	const kept: string[] = []
	let used = 0
	for (let index = lines.length - 1; index >= 0; index--) {
		const cost = lines[index].length + (kept.length > 0 ? 1 : 0)
		if (used + cost > budget) {
			break
		}
		kept.unshift(lines[index])
		used += cost
	}
	if (kept.length > 0 || lines.length === 0) {
		return kept
	}
	// slice(-0) would return the whole line, hence the explicit empty case.
	return [budget > 0 ? lines[lines.length - 1].slice(-budget) : ""]
}

/**
 * Cuts `text` to at most `maxChars` characters at line boundaries, the note included.
 * `head` keeps the start; `headAndTail` keeps two fifths from the start and three fifths from the end.
 */
export function truncateToolResultInPlace(
	text: string,
	maxChars: number,
	keep: CompactCapRule["keep"],
	hint: string,
): string {
	if (text.length <= maxChars) {
		return text
	}

	const lines = text.split("\n")
	const where = keep === "head" ? "" : " from the middle"
	const note = (keptChars: number, keptLines: number) =>
		`[Output cut: ${lines.length - keptLines} of ${lines.length} lines (${text.length - keptChars} of ` +
		`${text.length} characters) left out${where}. ${hint}]`

	// Room for the note (sized with the largest numbers it can carry) and the line breaks around it.
	const budget = Math.max(0, maxChars - note(0, 0).length - 2)

	if (keep === "head") {
		const head = takeHeadLines(lines, budget)
		const kept = head.join("\n")
		return `${kept}\n${note(kept.length, head.length)}`
	}

	const head = takeHeadLines(lines, Math.floor((budget * 2) / 5))
	const keptHead = head.join("\n")
	const tail = takeTailLines(lines.slice(head.length), budget - keptHead.length)
	const keptTail = tail.join("\n")
	return `${keptHead}\n${note(keptHead.length + keptTail.length, head.length + tail.length)}\n${keptTail}`
}

/**
 * The compact profile's replacement for the spill policy, applied where a tool result
 * becomes conversation content.
 *
 * - execute_command, search_files, list_files: at most COMPACT_TOOL_RESULT_MAX_CHARS characters,
 *   with a note on how to narrow the query.
 * - Tools on the spill bypass list (read_file caps itself, protocol tools): unchanged.
 * - Any other result over the inline budget, where the regular policy would spill it to an
 *   artifact: cut in place to that budget, keeping start and end.
 *
 * @param maxInlineChars - The task's inline budget (`resolveMaxInlineToolResultBytes`), applied as
 *   characters here.
 */
export function applyCompactToolResultCap(text: string, toolName: string | undefined, maxInlineChars: number): string {
	const rule = toolName ? COMPACT_CAP_RULES[toolName] : undefined
	if (rule) {
		return truncateToolResultInPlace(text, COMPACT_TOOL_RESULT_MAX_CHARS, rule.keep, rule.hint)
	}

	if (toolName && SPILL_BYPASS_TOOLS.has(toolName)) {
		return text
	}

	return truncateToolResultInPlace(text, maxInlineChars, "headAndTail", GENERIC_COMPACT_HINT)
}

/**
 * Returns the spill notice line of a previously spilled tool result, or
 * `undefined` when the text is not one.
 *
 * A later context pass that drops the body of such a result must keep this line:
 * it is the only place the artifact id and the `read_artifact` instruction
 * survive, and without it the full output is on disk with no name the model can
 * quote.
 */

/**
 * Returns the artifact-citing notice line of a reduced tool result, whether it
 * was reduced by the spill policy at push time or by the pruner under context
 * pressure, or `undefined` when the text carries no such line.
 *
 * This is what a pass that clears a result's body should call: after WS-C a
 * block can carry either notice, and dropping a prune notice strands the
 * `prune-*.txt` artifact exactly as dropping a spill notice would strand the
 * `tool-*.txt` one.
 */
export function extractArtifactNotice(text: string): string | undefined {
	if (!text.startsWith(SPILL_NOTICE_PREFIX) && !text.startsWith(PRUNE_NOTICE_PREFIX)) {
		return undefined
	}

	const firstLine = text.split("\n", 1)[0]
	return firstLine.includes('artifact "') ? firstLine : undefined
}
