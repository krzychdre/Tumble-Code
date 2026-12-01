# Memory and dream: fixes from the 2026-11-30 review - 2026-12-01

**Status:** done, branch `fix/review-memory-dream`.
**Source:** section "1. Pamięć i dream" of `ai_plans/2026-11-30_16-30_review-recent-changes.md` (the owner's working
copy; line references below are at `df4ab25be`).
**Scope:** items 1.1, 1.2, 1.3, 1.4, 1.5, 1.7, 1.8, 1.9. Not in scope: 1.6, 1.10, 1.11 (see the end).

## Touched files

- `src/core/memory/memoryScan.ts`: scan errors propagate (1.1).
- `src/core/memory/memoryFiles.ts`: `updateIndex` (inter-process lock + atomic replace of `MEMORY.md`), used by
  `appendIndexLine`, `syncMemoryIndex` and the new `editIndexEntry` (`editIndexHook` wraps it); `isNoteLink` (1.2);
  `replaceNoteKeepingAge` (compare-before-write, atomic) (1.3, 1.4).
- `src/core/memory/stateFile.ts`, `src/core/memory/snapshotDrift.ts`: state files through `safeWriteJson` (1.3); drift
  writes a note through `replaceNoteKeepingAge` (1.4).
- `src/core/memory/claimCheck.ts`: note through `replaceNoteKeepingAge`, index line through `editIndexEntry`, a verdict
  whose edit was skipped is not remembered (1.4).
- `src/core/memory/dreamConflicts.ts`: `checkDrop` (1.5); `editKeepingAge` through `replaceNoteKeepingAge` (1.4).
- `src/core/memory/autoDream.ts`: `changedMeanwhile` before every write of a pair answer (1.4), DROP checked (1.5),
  heartbeat while running (1.7), rollback on every unfinished run including an abort (1.8).
- `src/core/memory/consolidationLock.ts`: `holdConsolidationLock`, `HEARTBEAT_MS` (1.7).
- `src/core/memory/paths.ts`, `src/core/memory/memoryPrompt.ts`: owner record of an isolated project dir (1.9).
- Tests: `memoryScan`, `memoryFiles`, `dreamConflicts`, `claimCheck`, `snapshotDrift`, `consolidationLock`,
  `autoDream`, `paths` specs in `src/core/memory/__tests__/`.
- `.changeset/memory-dream-safe-writes.md`.

Every test below was proven by a mutation: the named line was broken on purpose, the test went red, and the line was
restored.

## 1.1 A failed scan emptied the index

Wrong: `memoryScan.ts:87` returned `[]` for every `readdir` error and `Promise.allSettled` dropped every note whose
read failed (EMFILE, EACCES, an aborted signal). `autoDream.ts:371` passed that list to `syncMemoryIndex`, which
deleted the index line of every note missing from it.

Fix: only ENOENT on the directory means "no notes"; a note that vanished between the listing and the read (ENOENT)
or a directory named `*.md` (EISDIR) is skipped; every other error rejects. Callers checked: the dream catches it in
`executeAutoDream` (logs, rolls the lock back, no index write); the extraction rejects before its model call and
`TaskLifecycle` logs it; recall (`prefetch.ts`) already maps a rejection to no memories. `readIndex` in
`memoryFiles.ts` had the same pattern (any read error read as an empty index, then rewritten): now only ENOENT.

Tests: `memoryScan.spec.ts` "rejects when the directory cannot be listed" (ENOTDIR) and "rejects when a note cannot be
read" (aborted signal). Mutation: both catches back to swallowing everything, both tests red.

## 1.2 Index lines linking files outside the memory dir were deleted

Wrong: `memoryFiles.ts:171` dropped every list line whose `.md` link was not a scanned note, including
`../ai_plans/x.md`, `docs/a.md` and `https://.../guide.md`.

Fix: `isNoteLink`: only a bare file name (no `/`, `\` or `:`) can be a dead note link. Links into subdirectories of the
memory dir are left alone too; no writer creates notes there.

Test: `memoryFiles.spec.ts` "syncMemoryIndex keeps lines that link a path, a URL or a document outside the memory dir".
Mutation: `isNoteLink` always true, red.

## 1.3 Non-atomic writes

Wrong: `stateFile.ts:32` (`.claim-checks.json`, `.dream-pairs.json`) and `snapshotDrift.ts:344` (`.drift-checks.json`)
used `fs.writeFile`, against `.roo/rules-code/use-safeWriteJson.md`; `MEMORY.md` (`memoryFiles.ts:141`, `:185`,
`:303`, `claimCheck.ts:374`) was rewritten in place.

Fix: the state files go through `safeWriteJson`. `MEMORY.md` goes through `updateIndex`, which replaces the file with
the existing `writeFileAtomic` (`@tumble-code/core/fs`: temp file, fsync, rename). Notes rewritten in place by the
drift check, the claim check and a CONFLICT go through `replaceNoteKeepingAge`, which uses `writeFileAtomic` too.

Tests: `memoryFiles.spec.ts` "replaces MEMORY.md and the state files instead of rewriting them in place" and
`snapshotDrift.spec.ts` "replaces its state file instead of rewriting it in place" (the inode changes). Mutation:
`fs.writeFile` back in `updateIndex`, `writeStateEntries` and drift `writeState`, red.

## 1.4 Extraction and dream overwrote each other

Wrong: the dream wrote text computed from the note as read before the model call (`dreamConflicts.ts:173`
`editKeepingAge`, `memoryFiles.ts:314` via `writeMerge`, `snapshotDrift.ts:526`, `claimCheck.ts:374`), so an
`Update <date>:` appended meanwhile by an extraction (same window, another window or the CLI) was lost; DROP and MERGE
archived a note that had just grown. `appendIndexLine`, `syncMemoryIndex`, `editIndexHook` and the claim check's index
edit read, changed and wrote `MEMORY.md` with nothing between two processes.

Fix:

- Notes: compare before write. `decidePair` re-reads both notes after the model answered (after the CONFLICT
  confirmation too) and, when either differs from what the model saw, writes nothing and counts the pair as
  unanswered, so the next run asks again with the new text. The drift check and the claim check write through
  `replaceNoteKeepingAge`, which skips a note that changed; the claim check then does not remember the verdict either.
  A remaining window of a few milliseconds between the re-read and the write is accepted.
- `MEMORY.md`: every read-modify-write runs inside `withLockedJsonTransaction` (`@tumble-code/core/fs`, the
  `proper-lockfile` lock `ProviderSettingsManager` uses for `~/.roo/settings.json`), with the read inside the lock.

Tests: `dreamConflicts.spec.ts` "a MERGE / DROP / CONFLICT is not written over text an extraction added while the
model read the notes" (the fake model appends to the note during its answer; the update survives, nothing is archived,
the pair is asked again); `claimCheck.spec.ts` "leaves a note that changed while the model answered, and does not
remember the answer"; `snapshotDrift.spec.ts` "leaves a memory that changed while git was asked"; `memoryFiles.spec.ts`
"indexes every note when several are saved at once". Mutations: `changedMeanwhile` never true (3 dream cases red);
`replaceNoteKeepingAge` without the compare (claim and drift red); the claim skip removed (claim red); `updateIndex`
without the lock (concurrent saves lose 3 of 4 lines, red).

## 1.5 DROP archived a note without a check

Wrong: `autoDream.ts:292` archived the note the model named, with no check, unlike MERGE (`checkMerge`).

Fix: `checkDrop` in `dreamConflicts.ts` reuses `keepsFacts` (the same 90% distinctive-fact coverage as MERGE): the
kept note's whole text must hold the dropped note's facts, otherwise the answer is refused.

Test: `dreamConflicts.spec.ts` "a DROP of a note with facts the other lacks is refused". Mutation: `checkDrop` result
ignored, red. The existing "DROP archives the named file" and the run summary test keep the allowed path covered.

## 1.7 A long run lost its lock after an hour

Wrong: `consolidationLock.ts:78` reclaims a lock older than `HOLDER_STALE_MS` even with a live PID, and the mtime was
stamped only at acquisition, so a run longer than an hour could be joined by another process.

Fix: `holdConsolidationLock` re-stamps the lock mtime every `HEARTBEAT_MS` (5 min) while `executeAutoDream` runs; the
release stops the timer and awaits the last stamp, in `finally`, before any rollback.

Test: `consolidationLock.spec.ts` "is not taken over from a live run that holds it longer than HOLDER_STALE_MS".
Mutation: the heartbeat stamps an old time, red.

## 1.8 An aborted dream silenced the dream for a day

Wrong: on abort `autoDream.ts:457` returned without a rollback, saying "the killer already handled cleanup";
`drainInFlight` (`extractMemories.ts:130`), the only caller that aborts, only calls `abort()`. The fresh lock mtime
then kept the 24 h time gate shut.

Fix: the run rolls the lock back in `finally` whenever it did not finish, abort included; that is the only rollback of
a started run, so it happens exactly once. The comment and the module docstring say so.

Test: `autoDream.spec.ts` "an aborted dream rolls the lock back, so the time gate passes again" (real lock, no spies).
Mutation: rollback skipped on abort, red.

## 1.9 Different workspaces shared one isolated memory dir

Wrong: `sanitizeCwd` (`paths.ts:141`) maps `/home/u/a.b`, `/home/u/a_b` and `/home/u/a b` to one name and the isolated
layout recorded nothing to tell them apart.

Fix: `ensureMemoryDirExists(cwd)` (called when the prompt is built) writes the workspace path to
`<base>/projects/<name>/.workspace` unless the file exists (`wx`). `getAutoMemPath` reads it: no record or the same
workspace (`samePath`) gives `<name>`; another workspace gives `<name>-<8 hex of sha256(cwd)>`. An existing dir
without a record is adopted by the first workspace that builds a prompt there, so no memories move. A recorded owner
is cached per process. The shared layout (Claude Code's slug) is unchanged.

Tests: `paths.spec.ts` "get separate memory dirs, the first one keeping the plain name" and "an existing memory dir
without an owner is kept by the first workspace that uses it". Mutations: owner ignored (first red), unowned dir
treated as foreign (second red).

## Not done

- 1.6 (size and cost cap of a run): the owner removed the note caps in #1403; a cap is the owner's decision.
- 1.10 (index lines past the prompt's 200-line cut) and 1.11 (model text written verbatim): not requested.
- `rewriteMemoryBody` (the MERGE write) still uses `fs.writeFile`: it runs only after `changedMeanwhile`, and 1.3
  named the index and the state files.
- A note save (`saveMemoryDraft`'s `appendFile`) takes no lock; the dream's compare-before-write is what protects it.

## Checks

- `cd src && npx vitest run core/memory --maxWorkers=2`
- the specs that use the memory paths outside the folder: `core/prompts/__tests__/compact-profile-prompt.spec.ts`,
  `compact-off-golden.spec.ts`, `core/tools/__tests__/validateToolUse.memory.spec.ts`,
  `core/task/__tests__/ApiRequestBuilder.system-prompt.spec.ts`, `Task.condense-handler-invalidation.spec.ts`,
  `Task.memory-coordinator-invalidation.spec.ts`
- `pnpm check-types`, eslint on the touched files, `pnpm knip`, `node scripts/check-changesets.mjs`
