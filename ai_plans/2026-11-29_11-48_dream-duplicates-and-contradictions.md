# Dream: find duplicate and contradicting memories, keep the dated history

Status: approved by the owner on 2026-11-29 (decisions below), in implementation. Builds on the per-project session
gate (#1382) and the start-up and after-extraction triggers (#1385), both merged.

Touched (planned): `src/core/memory/autoDream.ts`, a new `src/core/memory/dreamCandidates.ts`, a new
`src/core/memory/dreamConflicts.ts`, `src/core/memory/memoryFiles.ts`, their specs.

## Problem

The dream runs, finishes without an error and changes almost nothing. Measured on 2026-11-29 on the real shared
memory directories (`~/.claude/projects/<slug>/memory`):

| Store              | Notes | Pairs the current finder asks about (Jaccard >= 0.35) | Most similar pair |
| ------------------ | ----- | ----------------------------------------------------- | ----------------- |
| private-things     | 154   | 0                                                     | 0.26              |
| lids-uniform-api   | 111   | 0                                                     | 0.26              |
| lab-overview-cloud | 43    | 0                                                     | 0.17              |
| Roo-Code           | 220   | 1                                                     | 0.48              |

The same stores hold real duplicates and real contradictions that the finder never shows to the model:

- Roo-Code `project_changesets_1_0_0_reset.md` (2026-08) describes `changeset:version` as "copy CHANGELOG into
  `src/`, run `changeset version`, copy back". `project_unified_release_system.md` (decision 2026-10-24, merged
  #1055-#1058) replaced it: `changeset version` + `format-changelog.mjs` + `sync-cli-version.mjs`, labeled summaries.
  The old procedure held until 2026-10-25; nothing in the old note says so.
- Roo-Code `project_cli_vscode_section_mirror.md` (2026-11-25: VS Code writes a `vscode` section of
  `~/.roo/cli-settings.json`, CLI `models` entries) and `user_cli_settings_vscode_driven.md` (the same day, later:
  one `~/.roo/settings.json`, `models`/`modes` removed entirely, "never reintroduce them"). A reader of the first note
  alone gets the opposite of the current rule.
- private-things `project_asr_server.md` + `project_asr_server_trial_log.md`: two notes that complete each other (the
  server and the log of its trials), better read as one.

## What happens today

1. **Finder** (`findMergeCandidates`, `autoDream.ts`): words of the file name and the one-line description only,
   Jaccard overlap, threshold 0.35, same type only, at most `MAX_DREAM_QUERIES = 3` pairs. Two notes on one topic
   rarely share a third of their name and description words, so the bodies, where the topic really shows, are never
   compared.
2. **Judge** (`DREAM_SYSTEM_PROMPT`): KEEP, DROP 1/2 or MERGE. The prompt says "when they disagree, the newer file
   wins". A contradiction is therefore merged away: the older statement disappears and no note says that it used to
   hold, or until when.
3. **"Newer"** is the file mtime. Extraction appends `Update <date>:` lines and the drift check writes its
   `> Checked against main ...` line, both bump the mtime, so the most recently touched note looks newest, not the one
   holding the later decision.
4. **Merge write** (`decidePair`): `rewriteMemoryBody(a, ...)` overwrites file 1 and only file 2 is archived. The
   original text of file 1 is lost, although the module promises that the dream never deletes (the drift and claim
   checks do copy to `.archive/` first). The MEMORY.md line of file 1 keeps the old description.
5. **No memory of answers**: once the finder returns more pairs, the same top pairs would be asked again every run
   and the dream would never get past them (the claim check solved this with `.claim-checks.json`).

## Owner decisions (2026-11-29)

1. A conflict keeps the older note with a dated annotation. When the older note is outdated as a whole, it is
   annotated as outdated and then archived.
2. Only notes of the same type are paired.
3. At most 5 pairs are asked per run.
4. Every run writes one summary line to the log.
5. Notes that complete each other (one topic, compatible facts) are found and merged too, not only duplicates.

## Goals

- Show the judge the pairs that really cover one topic, found by code (no model, deterministic, cheap).
- A contradiction is never merged away. The older note says which statement held until which date and where the
  current rule is; the newer one keeps one dated history line about what it replaced.
- Notes that complete each other become one note, and the code proves that no fact of either original got lost.
- Apart from a MERGE text (checked for coverage, see step 3), every written word is either quoted from a note or
  produced by code. A small, unreliable model only classifies and copies sentences; the code checks every copied
  sentence and every date against the notes before writing.
- Every edit stays recoverable (`.archive/` copy first), as today for the drift and claim checks.
- Works on weak local models ([[feedback-design-for-weak-models]]): one short completion per pair, fixed answer
  format; an answer the code cannot read writes nothing and the pair is asked again next run.
- A run that changes nothing still leaves one log line.

Not in scope: contradictions inside one note (notes already carry `Update <date>:` lines), contradictions between
three or more notes in one step (chains are handled pair by pair over several runs), embeddings.

## Design

### Step 0: merge keeps the original (defect fix)

- `decidePair` copies file 1 to `.archive/` (`copyToArchive`) before `rewriteMemoryBody`.
- The merged note's MEMORY.md line gets the new description (same edit the claim check already makes to index lines).
- The MERGE prompt loses "when they disagree, the newer file wins" and says "if they disagree, answer KEEP"; step 3
  turns disagreement into its own verdict.
- Regression test: after a MERGE the archive holds both originals byte for byte.

### Step 1: finder on the whole note (`dreamCandidates.ts`)

TF-IDF cosine over name + description + body, pure code:

- tokens: lower-case words of 3+ characters starting with a letter (identifiers such as `cli-settings.json`,
  `syncMemoryIndex` stay whole); pure numbers dropped (PR numbers collided across repos before); the existing status
  stopwords kept; frontmatter keys (`name`, `description`, `metadata`, `type`) dropped;
- weight `(1 + ln tf) * ln(N / df)`, vectors normalized; a word of one note only cannot link two notes but stays in
  the norm, otherwise two short notes sharing one common word score as twins (1.0);
- only notes of the same type are paired (owner decision 2);
- pairs at or above `CANDIDATE_SIMILARITY = 0.22`, most similar first, each note in at most one pair per run, older
  note first;
- every note of the store is read, not the 200 most recent the recall manifest shows;
- "older" and "newer" by the note's written date: the latest `YYYY-MM-DD` in the note (body, description, `modified:`
  frontmatter, the drift line's "note from `<date>`"), the mtime only when the note has no date. Extraction's
  `Update <date>:` lines and the drift line bump the mtime, so the mtime alone says which note was touched last, not
  which holds the later decision.

Measured with this formula on 2026-11-29:

| Store              | Pairs >= 0.22 | Top pairs                                                                                     |
| ------------------ | ------------- | --------------------------------------------------------------------------------------------- |
| Roo-Code           | 10            | changesets reset + unified release 0.30 (2nd); cli vscode mirror + settings driven 0.24 (9th) |
| private-things     | about 20      | asr_server + asr_server_trial_log 0.46 (1st)                                                  |
| lids-uniform-api   | 9             | the `user_ryczalt_income` + `user_notonlytv_sdr_dongle` noise pair falls below 0.20           |
| lab-overview-cloud | 0             |                                                                                               |

Both known contradictions and the known complementary pair surface; noise surfaces too, so the judge stays the
filter and KEEP stays the default.

Cost: one read of every note per dream (220 small files), no model call.

### Step 2: remember the answers (`.dream-pairs.json`)

Next to `.claim-checks.json`, same shape and helpers (extract a shared load/save/prune helper from `claimCheck.ts`
rather than copying it):

- key: both file names (sorted) + a hash of both contents;
- KEEP: not asked again for 60 days or until either note changes;
- a refused answer (a step 3 check failed): not asked again until either note changes;
- entries of notes that no longer exist are pruned.

`MAX_DREAM_QUERIES = 5` pairs per run (owner decision 3); the Roo-Code backlog of 15 pairs drains in 3 runs.

### Step 3: the verdicts

The prompt shows File 1 = older, File 2 = newer, each with its written date. New `DREAM_SYSTEM_PROMPT` answers (one
of):

```text
KEEP
DROP 1
DROP 2
MERGE
<one-line summary>
<merged text>
CONFLICT
SCOPE: PART or WHOLE
OLD: <one sentence copied exactly from File 1 that File 2 no longer agrees with>
NEW: <one sentence copied exactly from File 2 that replaced it>
SINCE: <YYYY-MM-DD from File 2, or UNKNOWN>
```

Meaning, spelled out in the prompt with a worked example of each (shortened real pairs: the asr pair for MERGE, the
changesets pair for CONFLICT PART, the cli-settings pair for CONFLICT WHOLE):

- KEEP: different topics, or not sure.
- DROP 1 / DROP 2: that file says nothing the other one does not.
- MERGE: one topic, and the files do not disagree: duplicates, or one file completes the other (owner decision 5).
- CONFLICT: File 2 no longer agrees with something File 1 says. SCOPE WHOLE when nothing in File 1 still holds,
  PART otherwise.

The code accepts a MERGE only when:

1. neither body was cut for the prompt (`MAX_BODY_CHARS_IN_PROMPT`, as today);
2. the merged text keeps at least 90% of the distinctive facts of EACH original: backticked spans, paths, file
   names, identifiers containing `_`, `.`, `/` or `-` (link names and dates included), numbers of 2+ digits; a note
   without any of these counts its words of 5+ letters. This replaces today's "60% of the longer body" rule, which
   lets a merge silently drop most of the shorter note, exactly the risk of merging notes that complete each other.

The code accepts a CONFLICT only when:

1. OLD is a sentence of File 1 and NEW a sentence of File 2 after normalizing whitespace, case and markdown marks
   (`*`, `` ` ``, `_`); a sentence the model rephrased or invented is refused, so a quote can never be wrong;
2. SINCE is a date that File 2 itself contains, not later than File 2's written date and not earlier than File 1's.
   Otherwise the boundary is written as "no later than `<File 2's date>`";
3. a second, narrower question confirms it (`CONFLICT_CONFIRM_PROMPT`): only the two sentences, each with its note's
   description, and "does B say that A is no longer true? If B only repeats, confirms, narrows or adds detail to A,
   the answer is NO", one word YES or NO. Anything but YES refuses the conflict.

A refused answer writes nothing, is remembered (step 2), and is counted in the run's log line. An answer the code
cannot read at all (empty, prose, a MERGE without its text) is not remembered: a thinking model that ran out of
tokens answers nothing, and that must not settle the pair for 60 days.

### Step 4: what MERGE and CONFLICT write

Every note edited in place is copied to `.archive/` first; a note outdated as a whole moves there itself. Notes
annotated for a conflict keep their mtime, because the drift check reads the note's day from it.

**MERGE.** The older file keeps its name (other notes link to it) and its frontmatter, gets the merged body and the
new description, and ends with `Merged from <newer note name> on <today>.`, so a search for the archived note's name
still lands here. The newer file moves to `.archive/`; the index sync drops its line, and the kept note's index line
gets the new description.

**CONFLICT, SCOPE PART.** Older note, line inserted at the top of the body (after the drift line if there is one):

```text
> Superseded on 2026-10-25: "changeset:version copies root CHANGELOG.md into src/, runs changeset version, then copies back" held until then. Since then: "pnpm changeset:version = changeset version + scripts/format-changelog.mjs + scripts/sync-cli-version.mjs" (see [[project-unified-release-system]]).
```

Its description and MEMORY.md line get the suffix `(partly superseded 2026-10-25, see project-unified-release-system)`
after a space, so the index already warns before the note is opened.

**CONFLICT, SCOPE WHOLE** (owner decision 1). Older note, line inserted at the top of the body:

```text
> Outdated since 2026-11-25: replaced by [[user-cli-settings-vscode-driven]]. "VS Code writes ONE section, `vscode`, and the user's own keys win" held until then; since then: "the file is the only store (no copy, no sync)".
```

then the note moves to `.archive/` and the index sync drops its line. The note stays readable in the archive with the
reason on its first line.

**Newer note** (both scopes), one line appended at the end:

```text
History: until 2026-10-25 "changeset:version copies root CHANGELOG.md into src/, runs changeset version, then copies back" ([[project-changesets-1-0-0-reset]]).
```

with ` (archived)` after the link for SCOPE WHOLE. The link target is the note's `name:` slug, the linking convention
of the shared memory directory, or the file name without `.md` when `name:` holds a title instead of a slug, so Claude Code reads the same notes the same way. A pair whose older note already
carries a `> Superseded` line naming the newer one is settled and not asked again. A chain A -> B -> C is settled pair
by pair.

Recall needs no change: the warning sits in the description, the index line and the first body line, the three places
recall and the system prompt read.

### Step 5: one log line per run (owner decision 4)

```text
[memory] autoDream <memory dir>: drift N, claims N, pairs found N, asked N, keep N, drop N, merge N, conflict N (whole N), refused N, unanswered N
```

Logged at info level at the end of every run, also when nothing changed. Today such a run leaves no trace at all,
which is how this problem went unnoticed.

## Tests (lowest layer, `src/core/memory/__tests__`)

- finder: the two real Roo-Code pairs and the asr pair (shortened fixture notes) pair up; two notes sharing only
  status words or only numbers do not; different types never pair; each note in one pair; older first by written
  date, not mtime.
- verdict parsing: each answer, with `<think>` blocks and code fences; a CONFLICT with a missing SCOPE, OLD, NEW or
  SINCE is refused.
- merge: a merge that drops one fact-bearing line of the shorter note is refused; a complete merge writes the body,
  the description, the `Merged from` line and the index line; both originals archived (step 0 regression).
- conflict: exact annotation lines for the changesets fixture (PART) and the cli-settings fixture (WHOLE, note
  archived with its first line); a rephrased OLD sentence is refused and nothing is written; SINCE absent from File 2
  gives "no later than"; MEMORY.md suffix for PART, line gone for WHOLE.
- pair memory: KEEP not re-asked, re-asked after an edit, pruned after a delete; a settled conflict not re-asked.
- confirmation: a CONFLICT whose narrow question answers NO writes nothing and is remembered; the question carries
  both sentences and both descriptions; an unreadable answer is asked again next run; a note whose `name:` is a
  title is linked by its file name.
- log line: counts of a run with one answer of each kind.
- Each test proved by a mutation (drop the verbatim check, compare by mtime, skip the archive copy, use the old 60%
  rule, ...) that turns it red, then restored.

## Acceptance: dry runs on the real stores

As for the claim check (`project_dream_verifies_time_bound_claims`: unit tests passed while the first version made
about 9 wrong edits per run on real notes):

1. Copy Roo-Code, private-things, lids-uniform-api and lab-overview-cloud memory dirs to `/tmp`.
2. Code-only runs, before merging: the finder's pairs on each copy (listed in the PR); a stub that answers CONFLICT
   with invented sentences (100% refused); a stub that answers MERGE with a lossy text (100% refused); a stub that
   answers each pair's expected verdict with exact quotes (the edits are read one by one).
3. Live run with `Qwen3.8-27B` when the owner says epyc is free: three runs on the copies, every edit read, the owner
   reviews the diff. Expected: the two Roo-Code conflicts annotated (one archived as WHOLE if the model says so), no
   edit on the noise pairs. The asr pair is refused and remembered: its notes (13k and 35k characters) are longer
   than the prompt shows (`MAX_BODY_CHARS_IN_PROMPT`), so a merge would lose their tails.
4. `CANDIDATE_SIMILARITY` checked against what was asked vs. what was useful.

## Branches

Stacked (all four change `autoDream.ts`), each from the previous one's tip, merged bottom-up:

1. `fix/dream-merge-keeps-original` (step 0), changeset `Fixed:`
2. `feat/dream-candidates-whole-note` (steps 1 and 2), changeset `Improved:`
3. `feat/dream-conflicts-dated-history` (steps 3 and 4), changeset `Improved:`
4. `feat/dream-run-summary-log` (step 5), no changeset (log only)
