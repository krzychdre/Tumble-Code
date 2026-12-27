/**
 * Remember `text` as the latest snapshot of `id` and return what it adds:
 * the appended part, or the whole text when it does not extend the previous
 * snapshot. Null when nothing changed.
 */
function appendDelta(snapshots: Map<number, string>, id: number, text: string): string | null {
	const previous = snapshots.get(id) || ""
	if (text === previous) return null

	snapshots.set(id, text)
	return text.startsWith(previous) ? text.slice(previous.length) : text
}

/**
 * Compute a compact delta for structured strings (for tool_use snapshots).
 *
 * Unlike append-only text streams, tool-use payloads are often full snapshots
 * where edits happen before a stable suffix (e.g., inside JSON strings). This
 * extracts the inserted segment when possible; otherwise it falls back to the
 * full snapshot so consumers can recover.
 */
function structuredAppendDelta(snapshots: Map<number, string>, id: number, fullContent: string): string | null {
	const previous = snapshots.get(id) || ""
	if (fullContent === previous) {
		return null
	}

	snapshots.set(id, fullContent)

	if (previous.length === 0) {
		return fullContent
	}

	if (fullContent.startsWith(previous)) {
		return fullContent.slice(previous.length)
	}

	let prefix = 0
	while (prefix < previous.length && prefix < fullContent.length && previous[prefix] === fullContent[prefix]) {
		prefix++
	}

	let suffix = 0
	while (
		suffix < previous.length - prefix &&
		suffix < fullContent.length - prefix &&
		previous[previous.length - 1 - suffix] === fullContent[fullContent.length - 1 - suffix]
	) {
		suffix++
	}

	const isPureInsertion = fullContent.length >= previous.length && prefix + suffix >= previous.length
	return isPureInsertion ? fullContent.slice(prefix, fullContent.length - suffix) : fullContent
}

/**
 * Tracks per-message snapshots for streaming JSON output so repeated partial
 * updates only emit newly added text, structured tool-use insertions, or new
 * command output bytes.
 */
export class JsonDeltaTracker {
	private readonly textSnapshots = new Map<number, string>()
	private readonly toolUseSnapshots = new Map<number, string>()
	private readonly commandOutputSnapshots = new Map<number, string>()

	textDelta(msgId: number, fullContent: string | undefined): string | null {
		return fullContent ? appendDelta(this.textSnapshots, msgId, fullContent) : null
	}

	structuredDelta(msgId: number, fullContent: string | undefined): string | null {
		return fullContent ? structuredAppendDelta(this.toolUseSnapshots, msgId, fullContent) : null
	}

	commandOutputDelta(commandId: number, fullOutput: string | undefined): string | null {
		return appendDelta(this.commandOutputSnapshots, commandId, fullOutput ?? "")
	}

	clearText(key: number): void {
		this.textSnapshots.delete(key)
	}

	clearMessage(msgId: number): void {
		this.textSnapshots.delete(msgId)
		this.toolUseSnapshots.delete(msgId)
	}

	clearCommandOutput(commandId: number): void {
		this.commandOutputSnapshots.delete(commandId)
	}

	reset(): void {
		this.textSnapshots.clear()
		this.toolUseSnapshots.clear()
		this.commandOutputSnapshots.clear()
	}
}
