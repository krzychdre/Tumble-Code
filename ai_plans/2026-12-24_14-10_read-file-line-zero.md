# read_file accepts zeros in its line parameters - 2026-12-24

**Status:** implemented on `fix/read-file-line-zero`.
**Touched:** `src/core/tools/ReadFileTool.ts`, `src/core/tools/__tests__/readFileTool{,.compact}.spec.ts`

## Symptom

18 recorded `read_file` calls were refused with "must be a 1-indexed line number (got 0)", ten of them in two
consecutive turns of one task. Models under a strict schema fill every parameter and send 0 for the ones they do not
need, for example `mode: "slice"` with `indentation: { anchor_line: 0, max_levels: 0, max_lines: 0 }`.

## Cause

`executeNew` refused `offset` below 1, and `anchor_line` below 1 without looking at `mode`, although slice mode never
reads the `indentation` object. Behind that check, `limit: 0` gave an empty slice ("Showing lines 1-0"), and `limit: 0`
or `max_lines: 0` in indentation mode gave the anchor line alone.

## Fix

- `offset`, `limit` and `max_lines` below 1 count as not given, so the default applies. This is the rule of the compact
  profile (`compactReadOffset`, `compactReadLimit`), negative values included. The approval row shows the same range.
- `anchor_line` below 1 is refused only in indentation mode. The message says what to send and gives the call that
  reads the file from the start.
- `max_levels: 0` already means unlimited and stays.

## Tests

`readFileTool.spec.ts`: zeros and negatives in slice mode and without a mode, the truncation notice for offset 0, zeros
beside a valid anchor, the refusal in indentation mode. The two
`readFileTool.compact.spec.ts` cases that pinned the refusal of offset 0 are gone.

## Not covered

A negative `max_levels` still returns the anchor line alone.
