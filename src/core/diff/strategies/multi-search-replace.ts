import { ToolProgressStatus } from "@tumble-code/types"

import { everyLineHasLineNumbers, stripLineNumbers } from "../../../integrations/misc/extract-text"
import { ToolUse, DiffStrategy, DiffResult, DiffLineFragment } from "../../../shared/tools"

import {
	repairStrayMarkers,
	repairTruncatedDiff,
	unescapeMarkers,
	validateMarkerSequencing,
} from "./multi-search-replace-markers"
import {
	type AppliedEdit,
	ambiguousFragmentError,
	findExactMatches,
	findFragmentOffsets,
	formatNoMatchError,
	fuzzySearch,
	getSimilarity,
	lineAt,
	reindentReplacement,
	shiftLine,
} from "./multi-search-replace-matching"

const BUFFER_LINES = 40 // Number of extra context lines to show before and after matches

/*
	Regex parts:

	1. (?:^|\n)
	  Ensures the first marker starts at the beginning of the file or right after a newline.

	2. (?<!\\)<<<<<<< SEARCH\s*\n
	  Matches the line "<<<<<<< SEARCH" (ignoring any trailing spaces) – the negative lookbehind makes sure it isn't escaped.

	3. ((?:[ \t]*:start_line:\s*(\d+)\s*\n))?
	  Optionally matches a ":start_line:" line, which may be indented (GLM writes " :start_line:139").
	  The outer capturing group is group 1 and the inner (\d+) is group 2.

	4. ((?:[ \t]*:end_line:\s*(\d+)\s*\n))?
	  Optionally matches a ":end_line:" line, also possibly indented. Group 3 is the whole match and group 4 is the digits.

	5. ((?<!\\)-------\s*\n|(?<=:(?:start|end)_line:\s*\d+\s*\n)[ \t]*-------\s*\n)?
	  Optionally matches the "-------" marker line (group 5). It may be indented only right after a
	  line-number header; an indented "-------" as the first line of a header-less block is search content.

	6. ([\s\S]*?)(?:\n)?
	  Non‐greedy match for the "search content" (group 6) up to the next marker.

	7. (?:(?<=\n)(?<!\\)=======\s*\n)
	  Matches the "=======" marker on its own line.

	8. ([\s\S]*?)(?:\n)?
	  Non‐greedy match for the "replace content" (group 7).

	9. (?:(?<=\n)(?<!\\)>>>>>>> REPLACE)(?=\n|$)
	  Matches the final ">>>>>>> REPLACE" marker on its own line (and requires a following newline or the end of file).
*/
const DIFF_BLOCK_REGEX =
	/(?:^|\n)(?<!\\)<<<<<<< SEARCH>?\s*\n((?:[ \t]*:start_line:\s*(\d+)\s*\n))?((?:[ \t]*:end_line:\s*(\d+)\s*\n))?((?<!\\)-------\s*\n|(?<=:(?:start|end)_line:\s*\d+\s*\n)[ \t]*-------\s*\n)?([\s\S]*?)(?:\n)?(?:(?<=\n)(?<!\\)=======\s*\n)([\s\S]*?)(?:\n)?(?:(?<=\n)(?<!\\)>>>>>>> REPLACE)(?=\n|$)/g

export class MultiSearchReplaceDiffStrategy implements DiffStrategy {
	private fuzzyThreshold: number
	private bufferLines: number

	getName(): string {
		return "MultiSearchReplace"
	}

	constructor(fuzzyThreshold?: number, bufferLines?: number) {
		// Use provided threshold or default to exact matching (1.0)
		// Note: fuzzyThreshold is inverted in UI (0% = 1.0, 10% = 0.9)
		// so we use it directly here
		this.fuzzyThreshold = fuzzyThreshold ?? 1.0
		this.bufferLines = bufferLines ?? BUFFER_LINES
	}

	private validateMarkerSequencing(diffContent: string, lineMap?: number[]): { success: boolean; error?: string } {
		return validateMarkerSequencing(diffContent, lineMap)
	}

	private repairTruncatedDiff(diffContent: string): string {
		return repairTruncatedDiff(diffContent)
	}

	async applyDiff(
		originalContent: string,
		diffContent: string,
		_paramStartLine?: number,
		_paramEndLine?: number,
	): Promise<DiffResult> {
		// Repair truncated diffs before validation (common with Grok and other models
		// whose output gets cut off mid-stream, leaving missing ======= and >>>>>>> REPLACE markers),
		// then drop stray '=======' / '>>>>>>> REPLACE' lines whose meaning is unambiguous.
		const { diff: repairedDiff, lineMap } = repairStrayMarkers(this.repairTruncatedDiff(diffContent))

		const validseq = this.validateMarkerSequencing(repairedDiff, lineMap)
		if (!validseq.success) {
			return {
				success: false,
				error: validseq.error!,
			}
		}

		const matches = [...repairedDiff.matchAll(DIFF_BLOCK_REGEX)]
		if (matches.length === 0) {
			return {
				success: false,
				error: `Invalid diff format - missing required sections\n\nDebug Info:\n- Expected Format: <<<<<<< SEARCH\\n:start_line: start line\\n-------\\n[search content]\\n=======\\n[replace content]\\n>>>>>>> REPLACE\n- Tip: Make sure to include start_line/SEARCH/=======/REPLACE sections with correct markers on new lines`,
			}
		}

		const lineEnding = originalContent.includes("\r\n") ? "\r\n" : "\n"
		let resultLines = originalContent.split(/\r?\n/)
		// Edits applied so far, in order, as positions in resultLines at the time of each edit.
		const appliedEdits: AppliedEdit[] = []
		// `editCount` is the number of edits applied up to and including this one.
		const fragmentEdits: { blockIndex: number; line: number; lineCount: number; editCount: number }[] = []
		const diffResults: DiffResult[] = []
		let appliedCount = 0

		const replacements = matches
			.map((match, index) => ({
				// Where the block sits in the model's diff (1-based) and its declared
				// :start_line:, so a failure can name the block (the list is sorted below).
				block: { blockIndex: index + 1, startLine: Number(match[2] ?? 0) || undefined },
				startLine: Number(match[2] ?? 0),
				searchContent: match[6],
				replaceContent: match[7],
			}))
			.sort((a, b) => a.startLine - b.startLine)

		for (const replacement of replacements) {
			let { searchContent, replaceContent } = replacement
			let startLine = replacement.startLine === 0 ? 0 : shiftLine(replacement.startLine, appliedEdits)

			searchContent = unescapeMarkers(searchContent)
			replaceContent = unescapeMarkers(replaceContent)

			// Strip line numbers from search and replace content if every line starts with a line number
			const hasAllLineNumbers =
				(everyLineHasLineNumbers(searchContent) && everyLineHasLineNumbers(replaceContent)) ||
				(everyLineHasLineNumbers(searchContent) && replaceContent.trim() === "")

			if (hasAllLineNumbers && startLine === 0) {
				startLine = parseInt(searchContent.split("\n")[0].split("|")[0])
			}

			if (hasAllLineNumbers) {
				searchContent = stripLineNumbers(searchContent)
				replaceContent = stripLineNumbers(replaceContent)
			}

			if (searchContent === replaceContent) {
				diffResults.push({
					success: false,
					...replacement.block,
					error:
						`Search and replace content are identical - no changes would be made\n\n` +
						`Debug Info:\n` +
						`- Search and replace must be different to make changes\n` +
						`- Use read_file to verify the content you want to change`,
				})
				continue
			}

			let searchLines = searchContent === "" ? [] : searchContent.split(/\r?\n/)
			let replaceLines = replaceContent === "" ? [] : replaceContent.split(/\r?\n/)

			if (searchLines.length === 0) {
				diffResults.push({
					success: false,
					...replacement.block,
					error: `Empty search content is not allowed\n\nDebug Info:\n- Search content cannot be empty\n- For insertions, provide a specific line using :start_line: and include content to search for\n- For example, match a single line to insert before/after it`,
				})
				continue
			}

			const endLine = startLine ? startLine + searchLines.length - 1 : 0
			const searchChunk = searchLines.join("\n")
			let matchIndex = -1
			let bestMatchScore = 0
			let bestMatchContent = ""
			let searchStartIndex = 0
			let searchEndIndex = resultLines.length

			if (startLine) {
				const exactStartIndex = startLine - 1
				const exactEndIndex = exactStartIndex + searchLines.length - 1
				const originalChunk = resultLines.slice(exactStartIndex, exactEndIndex + 1).join("\n")
				const similarity = getSimilarity(originalChunk, searchChunk)
				if (similarity >= this.fuzzyThreshold) {
					matchIndex = exactStartIndex
					bestMatchScore = similarity
					bestMatchContent = originalChunk
				} else {
					searchStartIndex = Math.max(0, startLine - (this.bufferLines + 1))
					searchEndIndex = Math.min(resultLines.length, startLine + searchLines.length + this.bufferLines)
				}
			}

			if (matchIndex === -1) {
				const midResult = fuzzySearch(resultLines, searchChunk, searchStartIndex, searchEndIndex)
				matchIndex = midResult.bestMatchIndex
				bestMatchScore = midResult.bestScore
				bestMatchContent = midResult.bestMatchContent
			}

			if (matchIndex === -1 || bestMatchScore < this.fuzzyThreshold) {
				// Try aggressive line number stripping as a fallback if regular matching fails
				const aggressiveSearchContent = stripLineNumbers(searchContent, true)
				const aggressiveReplaceContent = stripLineNumbers(replaceContent, true)
				const aggressiveSearchLines = aggressiveSearchContent ? aggressiveSearchContent.split(/\r?\n/) : []
				const aggResult =
					aggressiveSearchContent !== searchContent
						? fuzzySearch(resultLines, aggressiveSearchLines.join("\n"), searchStartIndex, searchEndIndex)
						: { bestMatchIndex: -1, bestScore: 0, bestMatchContent: "" }

				if (aggResult.bestMatchIndex !== -1 && aggResult.bestScore >= this.fuzzyThreshold) {
					matchIndex = aggResult.bestMatchIndex
					bestMatchScore = aggResult.bestScore
					bestMatchContent = aggResult.bestMatchContent
					searchContent = aggressiveSearchContent
					replaceContent = aggressiveReplaceContent
					searchLines = aggressiveSearchLines
					replaceLines = replaceContent ? replaceContent.split(/\r?\n/) : []
				} else {
					// The :start_line: hint may be off by more than the buffer, or past the end of the file.
					// Scan the whole file, but accept only an exact match at exactly one place, whatever
					// fuzzyThreshold says: a fuzzy match far from the hint would be a guess.
					const wholeFileMatches = startLine ? findExactMatches(resultLines, searchChunk) : []
					// Last resort: the SEARCH text starts or ends inside a line. Exact and unique only.
					const fileText = resultLines.join("\n")
					const fragmentOffsets =
						wholeFileMatches.length === 0 ? findFragmentOffsets(fileText, searchChunk) : []

					if (wholeFileMatches.length === 1) {
						matchIndex = wholeFileMatches[0]
						bestMatchScore = 1
						bestMatchContent = resultLines.slice(matchIndex, matchIndex + searchLines.length).join("\n")
					} else if (fragmentOffsets.length === 1) {
						const [offset] = fragmentOffsets
						const line = lineAt(fileText, offset)
						const isAtLineStart = offset === 0 || fileText[offset - 1] === "\n"
						const fragmentReplaceLines =
							isAtLineStart && replaceLines.length > 0
								? reindentReplacement([resultLines[line - 1]], searchLines, replaceLines)
								: replaceLines
						const newLines = (
							fileText.slice(0, offset) +
							fragmentReplaceLines.join("\n") +
							fileText.slice(offset + searchChunk.length)
						).split("\n")
						appliedEdits.push({ index: line - 1, lineDelta: newLines.length - resultLines.length })
						resultLines = newLines
						fragmentEdits.push({
							blockIndex: replacement.block.blockIndex,
							line,
							lineCount: Math.max(1, fragmentReplaceLines.length),
							editCount: appliedEdits.length,
						})
						appliedCount++
						continue
					} else if (fragmentOffsets.length > 1) {
						diffResults.push({
							success: false,
							...replacement.block,
							error: ambiguousFragmentError(fileText, fragmentOffsets),
						})
						continue
					} else {
						diffResults.push({
							success: false,
							...replacement.block,
							error: formatNoMatchError({
								resultLines,
								startLine,
								endLine,
								bufferLines: this.bufferLines,
								searchChunk,
								bestMatchContent,
								matchIndex,
								bestMatchScore,
								fuzzyThreshold: this.fuzzyThreshold,
								wholeFileMatches,
							}),
						})
						continue
					}
				}
			}

			const matchedLines = resultLines.slice(matchIndex, matchIndex + searchLines.length)
			const indentedReplaceLines = reindentReplacement(matchedLines, searchLines, replaceLines)
			resultLines = [
				...resultLines.slice(0, matchIndex),
				...indentedReplaceLines,
				...resultLines.slice(matchIndex + searchLines.length),
			]
			appliedEdits.push({ index: matchIndex, lineDelta: replaceLines.length - matchedLines.length })
			appliedCount++
		}

		if (appliedCount === 0) {
			return {
				success: false,
				failParts: diffResults,
				blockCount: matches.length,
			}
		}

		const lineFragments = fragmentEdits.map(({ blockIndex, line, lineCount, editCount }): DiffLineFragment => {
			const startLine = shiftLine(line, appliedEdits.slice(editCount))
			return { blockIndex, startLine, endLine: startLine + lineCount - 1 }
		})
		return {
			success: true,
			content: resultLines.join(lineEnding),
			failParts: diffResults,
			blockCount: matches.length,
			lineFragments,
		}
	}

	getProgressStatus(toolUse: ToolUse, result?: DiffResult): ToolProgressStatus {
		const diffContent = toolUse.params.diff
		if (diffContent) {
			const icon = "diff-multiple"
			if (toolUse.partial) {
				if (Math.floor(diffContent.length / 10) % 10 === 0) {
					const searchBlockCount = (diffContent.match(/SEARCH/g) || []).length
					return { icon, text: `${searchBlockCount}` }
				}
			} else if (result) {
				const searchBlockCount = (diffContent.match(/SEARCH/g) || []).length
				if (result.failParts?.length) {
					return {
						icon,
						text: `${searchBlockCount - result.failParts.length}/${searchBlockCount}`,
					}
				} else {
					return { icon, text: `${searchBlockCount}` }
				}
			}
		}
		return {}
	}
}
