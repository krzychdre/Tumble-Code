# read_file: cap on the result size, and reading on inside a line

**Status:** done on `fix/read-file-size-cap`.

**Touched:** `src/integrations/misc/read-window.ts` (new), `indentation-reader.ts`, `extract-text.ts`,
`src/core/tools/ReadFileTool.ts`, `helpers/compactRead.ts`, `toolArgParsers.ts`, `src/core/mentions/index.ts`, the
read_file definitions (full and compact), `packages/types`.

## Symptom

Of 19,109 recorded reads 283 were over 100,000 characters, the largest 555,000. Two of them in one turn overflowed a
262k-token window. Text after character 2,000 of a line could not be read at all.

## Cause

`readWithSlice` limited lines (2,000) and characters per line (2,000), not the sum, and the spill policy exempts
read_file because it "caps itself". A clipped line ended in "..." and the only position a call could name was a line.
PDF and DOCX text went through no limit.

## Fix

- `takeReadWindow` is the one place that picks the shown text for slice mode, indentation mode, the compact profile and
  file mentions. It stops at 100,000 characters (`READ_MAX_CHARS`; 16,000 under compact).
- New parameter `char_offset`: 1-based character in line `offset`. The read starts there without the 2,000-character
  clip, up to the cap, then goes on with the next lines. Missing, null, 0 and 1 mean the start of the line.
- Every cut prints the next call as JSON to copy, with `offset`, `char_offset` and `limit`. A clipped line carries its own
  call with `limit` 1, because the lines after it are already shown; without that the model would read them twice.
- A cut never splits a surrogate pair.
- A call with `char_offset` above 1 always reads in slice mode, so a model that copies `mode: "indentation"` along does
  not get the same block again.
- PDF, DOCX and XLSX text is sliced like a text file, and its lines are numbered once (they were numbered twice).
- All files and ranges of a legacy `files` call share one cap.

## Tests

`readFileTool.spec.ts` follows every printed call for four files (one 300,000-character line of emoji, many long lines, a
long line between short ones, an ordinary file) in both formats and compares the reassembled text with the file. Other
cases: exact notices, 0 and 1, past the end, indentation, legacy, documents, mentions, argument parsing.

## Not covered

- The cap counts characters, not tokens.
- A mention of a notebook (`.ipynb`) still inserts all its extracted text; read_file reads the raw JSON, with the cap.
- A folder mention has the cap per file, not for the folder.
