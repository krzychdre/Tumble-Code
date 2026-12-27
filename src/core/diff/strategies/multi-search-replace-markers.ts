export function unescapeMarkers(content: string): string {
	return content
		.replace(/^\\<<<<<<</gm, "<<<<<<<")
		.replace(/^\\=======/gm, "=======")
		.replace(/^\\>>>>>>>/gm, ">>>>>>>")
		.replace(/^\\-------/gm, "-------")
		.replace(/^\\:end_line:/gm, ":end_line:")
		.replace(/^\\:start_line:/gm, ":start_line:")
}

// Pattern allows optional '>' after SEARCH to handle AI-generated diffs
// (e.g., Sonnet 4 sometimes adds an extra '>')
const SEARCH_PATTERN = /^<<<<<<< SEARCH>?$/
const SEARCH = SEARCH_PATTERN.source.replace(/[\^$]/g, "") // Remove regex anchors for display
const SEP = "======="
const REPLACE = ">>>>>>> REPLACE"
const SEARCH_PREFIX = "<<<<<<<"
const REPLACE_PREFIX = ">>>>>>>"

function reportMergeConflictError(found: string, line: number) {
	return {
		success: false,
		error:
			`ERROR: Special marker '${found}' found in your diff content at line ${line}:\n` +
			"\n" +
			`When removing merge conflict markers like '${found}' from files, you MUST escape them\n` +
			"in your SEARCH section by prepending a backslash (\\) at the beginning of the line:\n" +
			"\n" +
			"CORRECT FORMAT:\n\n" +
			"<<<<<<< SEARCH\n" +
			"content before\n" +
			`\\${found}    <-- Note the backslash here in this example\n` +
			"content after\n" +
			"=======\n" +
			"replacement content\n" +
			">>>>>>> REPLACE\n" +
			"\n" +
			"Without escaping, the system confuses your content with diff syntax markers.\n" +
			"You may use multiple diff blocks in a single diff request, but ANY of ONLY the following separators that occur within SEARCH or REPLACE content must be escaped, as follows:\n" +
			`\\${SEARCH}\n` +
			`\\${SEP}\n` +
			`\\${REPLACE}\n`,
	}
}

function reportInvalidDiffError(found: string, expected: string, line: number) {
	return {
		success: false,
		error:
			`ERROR: Diff block is malformed: marker '${found}' found in your diff content at line ${line}. Expected: ${expected}\n` +
			"\n" +
			"CORRECT FORMAT:\n\n" +
			"<<<<<<< SEARCH\n" +
			":start_line: (required) The line number of original content where the search block starts.\n" +
			"-------\n" +
			"[exact content to find including whitespace]\n" +
			"=======\n" +
			"[new content to replace with]\n" +
			">>>>>>> REPLACE\n",
	}
}

function reportLineMarkerInReplaceError(marker: string, line: number) {
	return {
		success: false,
		error:
			`ERROR: Invalid line marker '${marker}' found in REPLACE section at line ${line}\n` +
			"\n" +
			"Line markers (:start_line: and :end_line:) are only allowed in SEARCH sections.\n" +
			"\n" +
			"CORRECT FORMAT:\n" +
			"<<<<<<< SEARCH\n" +
			":start_line:5\n" +
			"content to find\n" +
			"=======\n" +
			"replacement content\n" +
			">>>>>>> REPLACE\n" +
			"\n" +
			"INCORRECT FORMAT:\n" +
			"<<<<<<< SEARCH\n" +
			"content to find\n" +
			"=======\n" +
			":start_line:5    <-- Invalid location\n" +
			"replacement content\n" +
			">>>>>>> REPLACE\n",
	}
}

// A second '=======' inside one block. repairStrayMarkers already dropped the unambiguous
// ones, so what is left is "SEARCH / A / ======= / B / ======= / C" with text in both B and C.
function reportDuplicateSeparatorError(line: number) {
	return {
		success: false,
		error:
			`ERROR: A SEARCH/REPLACE block has more than one '=======' separator (the extra one is at line ${line}).\n` +
			"Each block must have exactly one '=======' line, between the text to find and the new text.\n" +
			"To change several places, write one complete block per place.\n" +
			"\n" +
			"CORRECT FORMAT:\n\n" +
			"<<<<<<< SEARCH\n" +
			":start_line:5\n" +
			"-------\n" +
			"[exact content to find]\n" +
			"=======\n" +
			"[new content to replace with]\n" +
			">>>>>>> REPLACE\n" +
			"\n" +
			"If the file itself contains a line '=======', write it as '\\=======' in your content.\n",
	}
}

/**
 * @param lineMap optional 1-based line number in the model's diff for each line of `diffContent`,
 *   so errors point at the line the model wrote even after repairStrayMarkers dropped lines.
 */
export function validateMarkerSequencing(
	diffContent: string,
	lineMap?: number[],
): { success: boolean; error?: string } {
	enum State {
		START,
		AFTER_SEARCH,
		AFTER_SEPARATOR,
	}
	const state = { current: State.START, line: 0 }
	const reportedLine = () => lineMap?.[state.line - 1] ?? state.line

	const lines = diffContent.split("\n")
	const searchCount = lines.filter((l) => SEARCH_PATTERN.test(l.trim())).length
	const sepCount = lines.filter((l) => l.trim() === SEP).length
	const replaceCount = lines.filter((l) => l.trim() === REPLACE).length

	const likelyBadStructure = searchCount !== replaceCount || sepCount < searchCount
	// Escaped markers mean the model is editing merge-conflict text; an unescaped conflict
	// '=======' it missed is then likelier than a doubled block separator.
	const escapesMarkers = lines.some((l) => /^\\(?:<<<<<<<|=======|>>>>>>>)/.test(l.trim()))

	for (const line of lines) {
		state.line++
		const marker = line.trim()

		// Check for line markers in REPLACE sections (but allow escaped ones)
		if (state.current === State.AFTER_SEPARATOR) {
			if (marker.startsWith(":start_line:") && !marker.startsWith("\\:start_line:")) {
				return reportLineMarkerInReplaceError(":start_line:", reportedLine())
			}
			if (marker.startsWith(":end_line:") && !marker.startsWith("\\:end_line:")) {
				return reportLineMarkerInReplaceError(":end_line:", reportedLine())
			}
		}

		switch (state.current) {
			case State.START:
				if (marker === SEP)
					return likelyBadStructure
						? reportInvalidDiffError(SEP, SEARCH, reportedLine())
						: reportMergeConflictError(SEP, reportedLine())
				if (marker === REPLACE) return reportInvalidDiffError(REPLACE, SEARCH, reportedLine())
				if (marker.startsWith(REPLACE_PREFIX)) return reportMergeConflictError(marker, reportedLine())
				if (SEARCH_PATTERN.test(marker)) state.current = State.AFTER_SEARCH
				else if (marker.startsWith(SEARCH_PREFIX)) return reportMergeConflictError(marker, reportedLine())
				break

			case State.AFTER_SEARCH:
				if (SEARCH_PATTERN.test(marker))
					return reportInvalidDiffError(SEARCH_PATTERN.source, SEP, reportedLine())
				if (marker.startsWith(SEARCH_PREFIX)) return reportMergeConflictError(marker, reportedLine())
				if (marker === REPLACE) return reportInvalidDiffError(REPLACE, SEP, reportedLine())
				if (marker.startsWith(REPLACE_PREFIX)) return reportMergeConflictError(marker, reportedLine())
				if (marker === SEP) state.current = State.AFTER_SEPARATOR
				break

			case State.AFTER_SEPARATOR:
				if (SEARCH_PATTERN.test(marker))
					return reportInvalidDiffError(SEARCH_PATTERN.source, REPLACE, reportedLine())
				if (marker.startsWith(SEARCH_PREFIX)) return reportMergeConflictError(marker, reportedLine())
				if (marker === SEP)
					return escapesMarkers
						? reportMergeConflictError(SEP, reportedLine())
						: reportDuplicateSeparatorError(reportedLine())
				if (marker === REPLACE) state.current = State.START
				else if (marker.startsWith(REPLACE_PREFIX)) return reportMergeConflictError(marker, reportedLine())
				break
		}
	}

	return state.current === State.START
		? { success: true }
		: {
				success: false,
				error: `ERROR: Unexpected end of sequence: Expected '${
					state.current === State.AFTER_SEARCH ? "=======" : ">>>>>>> REPLACE"
				}' was not found.`,
			}
}

/**
 * Repairs truncated diffs (common with Grok) by adding missing ======= and >>>>>>> REPLACE markers.
 * When the model's output gets cut off mid-stream, the diff may end after SEARCH content
 * without the separator or closing marker. This method detects that pattern and appends
 * the missing markers so the diff can still be parsed and applied.
 */
export function repairTruncatedDiff(diffContent: string): string {
	// Only repair if the diff has at least one SEARCH marker
	if (!/(?<!\\)<<<<<<< SEARCH/.test(diffContent)) {
		return diffContent
	}

	// Split into blocks based on SEARCH markers
	const blocks = diffContent.split(/(?=(?<!\\)<<<<<<< SEARCH)/)

	let repaired = ""

	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i]

		if (block.trim() === "") {
			continue
		}

		// Skip prefix blocks that don't contain a SEARCH marker
		// (e.g., the filename line before the first <<<<<<< SEARCH)
		if (!/(?<!\\)<<<<<<< SEARCH/.test(block)) {
			repaired += block
			continue
		}

		// Check if this block is complete (has both ======= and >>>>>>> REPLACE)
		const hasSeparator = /(?<=\n)(?<!\\)=======\s*\n/.test(block)
		const hasCloser = /(?<=\n)(?<!\\)>>>>>>> REPLACE(?=\n|$)/.test(block)

		if (hasSeparator && hasCloser) {
			// Block is complete — emit verbatim (keeps its own trailing separator)
			repaired += block
			continue
		}

		// Block needs repair. Build a clean block ending at >>>>>>> REPLACE, then
		// re-add an inter-block separator if more (non-empty) blocks follow, so the
		// appended closer never gets glued to the next "<<<<<<< SEARCH".
		const isLast = blocks.slice(i + 1).every((b) => b.trim() === "")
		const separator = isLast ? "" : "\n\n"

		if (hasSeparator && !hasCloser) {
			// Has ======= but missing >>>>>>> REPLACE — append closing marker
			const body = block.replace(/\s+$/, "")
			repaired += body + "\n>>>>>>> REPLACE" + separator
		} else if (hasCloser && !hasSeparator) {
			// Has >>>>>>> REPLACE but missing the ======= separator. Don't synthesize a
			// second closer; splice the separator in right before the existing closer so
			// everything above it becomes the SEARCH section.
			const body = block.replace(/\s+$/, "")
			repaired += body.replace(/(\n)(>>>>>>> REPLACE)(?=\n|$)/, "$1=======\n$2") + separator
		} else {
			// Missing both ======= and >>>>>>> REPLACE.
			const searchMatch = block.match(/^<<<<<<< SEARCH\n?([\s\S]*)$/)
			let content = (searchMatch?.[1] ?? "").replace(/\s+$/, "")

			// Peel off any leading Grok header directives (:start_line:, :end_line:, -------)
			// so the "first line is SEARCH" heuristic sees real content, not metadata. The
			// directives are preserved as a header on the SEARCH section. Same rule as the main
			// parser: a line-number directive may be indented, and so may a "-------" that follows one.
			let header = ""
			const isDirective = (line: string) =>
				/^(?:[ \t]*:(?:start|end)_line:\s*\d+|-------)\s*$/.test(line) ||
				(/:(?:start|end)_line:/.test(header) && /^[ \t]*-------\s*$/.test(line))
			let nlIdx: number
			while ((nlIdx = content.indexOf("\n")) !== -1 && isDirective(content.slice(0, nlIdx))) {
				header += content.slice(0, nlIdx + 1)
				content = content.slice(nlIdx + 1)
			}

			const firstNewlineIdx = content.indexOf("\n")
			if (firstNewlineIdx !== -1) {
				// First line is SEARCH content, rest is REPLACE content
				const searchContent = content.substring(0, firstNewlineIdx)
				const replaceContent = content.substring(firstNewlineIdx + 1)
				repaired +=
					"<<<<<<< SEARCH\n" +
					header +
					searchContent +
					"\n=======\n" +
					replaceContent +
					"\n>>>>>>> REPLACE" +
					separator
			} else if (header) {
				// Only a directive header plus a single content line: that line is the SEARCH
				// target (the user pinned it with start_line); the REPLACE section is empty.
				repaired += "<<<<<<< SEARCH\n" + header + content + "\n=======\n\n>>>>>>> REPLACE" + separator
			} else {
				// Single line — treat as empty SEARCH with content as REPLACE
				repaired += "<<<<<<< SEARCH\n=======\n" + content + "\n>>>>>>> REPLACE" + separator
			}
		}
	}

	return repaired || diffContent
}

/**
 * Drops stray '=======' and '>>>>>>> REPLACE' lines that weak models (GLM, Qwen) add to an
 * otherwise valid diff, but only where the intent is unambiguous:
 * - a second '=======' in a block with nothing but blank lines between it and the closer
 *   ("old / ======= / new / ======= / >>>>>>> REPLACE", or "old / ======= / ======= /
 *   >>>>>>> REPLACE" for a deletion);
 * - '=======' or repeated '>>>>>>> REPLACE' lines after a block's closer, with only blank lines
 *   up to the next block or the end of the diff.
 * "SEARCH / A / ======= / B / ======= / C" with text in both B and C stays as it is (the new text
 * could be B or C), and so does any block holding conflict lines such as "<<<<<<< HEAD" (escaped
 * or not: there a bare '=======' may be the conflict's own middle line); validation reports both.
 * Escaped markers ('\=======') never match. Runs after repairTruncatedDiff, so a doubled separator
 * whose closer was cut off is handled too.
 * Returns the diff and, for each of its lines, the 1-based line number in the input.
 */
export function repairStrayMarkers(diffContent: string): { diff: string; lineMap: number[] } {
	const lines = diffContent.split("\n")
	const isSearch = (i: number) => /^<<<<<<< SEARCH>?$/.test(lines[i].trim())
	const isSeparator = (i: number) => lines[i].trim() === "======="
	const isCloser = (i: number) => lines[i].trim() === ">>>>>>> REPLACE"
	const isBlank = (i: number) => lines[i].trim() === ""
	// Conflict lines, escaped or not: in such a block an unescaped '=======' may be file content.
	const isConflictLine = (i: number) => /^(?:\\?(?:<<<<<<<|>>>>>>>)|\\=======)/.test(lines[i].trim())
	const dropped = new Set<number>()

	let i = 0
	while (i < lines.length) {
		if (!isSearch(i)) {
			i++
			continue
		}

		let closer = i + 1
		while (closer < lines.length && !isCloser(closer) && !isSearch(closer)) {
			closer++
		}
		if (closer === lines.length || !isCloser(closer)) {
			i = closer
			continue
		}

		const separators: number[] = []
		let hasConflictLine = false
		for (let j = i + 1; j < closer; j++) {
			if (isSeparator(j)) separators.push(j)
			else if (isConflictLine(j)) hasConflictLine = true
		}
		if (!hasConflictLine && separators.length === 2) {
			let tailIsBlank = true
			for (let j = separators[1] + 1; j < closer; j++) {
				if (!isBlank(j)) tailIsBlank = false
			}
			if (tailIsBlank) {
				for (let j = separators[1]; j < closer; j++) dropped.add(j)
			}
		}

		let next = closer + 1
		while (next < lines.length && (isBlank(next) || isSeparator(next) || isCloser(next))) {
			next++
		}
		if (next === lines.length || isSearch(next)) {
			for (let j = closer + 1; j < next; j++) {
				if (!isBlank(j)) dropped.add(j)
			}
		}
		i = next
	}

	if (dropped.size === 0) {
		return { diff: diffContent, lineMap: lines.map((_, j) => j + 1) }
	}
	const kept = lines.map((_, j) => j).filter((j) => !dropped.has(j))
	return { diff: kept.map((j) => lines[j]).join("\n"), lineMap: kept.map((j) => j + 1) }
}
