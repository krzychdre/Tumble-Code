# apply_diff: a SEARCH text that is only part of a line

**Status:** done on branch `fix/apply-diff-line-fragment`.

**Touched:** `src/core/diff/strategies/multi-search-replace.ts`, `src/core/tools/ApplyDiffTool.ts`,
`src/shared/tools.ts` and their specs.

## Symptom

About 9% of real `apply_diff` calls failed (18% for one model), nearly all on Markdown files with long prose lines. In
65% of the failed blocks that could be compared, the SEARCH text was in the file verbatim, only not as whole lines: one
misspelled word, the beginning of a long list item, or several lines starting or ending inside a line.

## Cause

`MultiSearchReplaceDiffStrategy.applyDiff` compares the SEARCH text only with whole lines (`fuzzySearch`,
`findExactMatches`). A part of a long line scores a low similarity, so the block fails.

## Fix

- Last fallback, after every whole-line attempt: when the SEARCH text occurs verbatim at exactly one place in the current
  content, only that part is replaced, without the indentation logic. `fuzzyThreshold` does not apply.
- A place that would cut a word (letters, combining marks, digits and `_` on both sides of an end) does not count.
- Several places: the block fails, names the lines (at most 10) and asks for a longer SEARCH text or the whole line.
- The edit is recorded in `appliedEdits`, so the hints of later blocks stay right.
- The result lists such blocks in `lineFragments`; the tool result says for each that the rest of the line is still there.

The tool description stays: it recommends whole lines, which is still the best form.

## Tests

`multi-search-replace-line-fragment.spec.ts` (fragments, word ends, ambiguity, CRLF, block order and line shifts) and one
case in `applyDiffTool.spec.ts` for the text the model gets.

## Not covered

- A fragment with different whitespace or quotes than the file still fails.
- With a fuzzy threshold below 100%, a similar whole line still wins over a verbatim part of another line.
- `:start_line:` does not choose between several places of a fragment.
