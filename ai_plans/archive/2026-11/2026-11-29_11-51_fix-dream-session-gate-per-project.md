# Dream session gate counts this project's sessions: investigation & fix

**Status:** fixed on `fix/dream-session-gate-per-project`
**Related plans:** `2026-09-25_memory-writers-single-shot.md`, `2026-10-01_dream-verifies-time-bound-claims.md`
**Touched:**

- `src/core/memory/autoDream.ts`
- `src/core/memory/paths.ts`
- `src/core/memory/consolidationLock.ts`
- `src/core/task/TaskLifecycle.ts`
- `packages/agent-interchange/src/index.ts` (exports `samePath`)
- specs: `src/core/memory/__tests__/autoDream.spec.ts`, `consolidationLock.spec.ts`,
  `src/core/task/__tests__/TaskLifecycle.abort-memory-writers.spec.ts`

## Symptom

The user asked whether memory consolidation ("autoDream") runs at all, because it is silent. Its last run per
project is the mtime of `<memory dir>/.consolidate-lock`. On 2026-11-29 the store under `~/.claude/projects` showed
runs from 2026-10-05 to 2026-11-29 in about 25 projects and none in about 30. While tracing the gate cascade, the
session gate (minimum 5 sessions since the last dream) turned out to count the wrong thing.

## What was happening

- `TaskLifecycle.triggerMemoryBackgroundWriters` (`src/core/task/TaskLifecycle.ts`, the dream call) passed
  `provider.getTaskHistory()`, which is `TaskHistoryStore.getAll()` (`src/core/webview/TaskHistoryGateway.ts:771`):
  one store for every workspace. On 2026-11-29 it held tasks from a dozen workspaces since 2026-11-12, for example
  70 in lids-uniform-api, 69 in private-things, 14 in Roo-Code, 4 in lids-raw-api. Every project therefore passed the
  5-session gate on the first trigger after 24 h, even lids-raw-api with 4 tasks of its own.
- `countSessionsSince` (`consolidationLock.ts`) then subtracted 1 for the current task without checking that the
  current task was in the list.
- The comment at the call site said `ts` is a creation time. `taskMetadata.ts:113` sets it to the last relevant
  message's time, so it is the task's last activity.
- With `autoMemoryShareWithClaudeCode` on (the user's setting), the memory dir is Claude Code's, but Claude Code
  sessions in that project were never counted.
- The 10 minute scan throttle was one module-wide timestamp, so a scan of one project delayed every other project
  in the same extension host. With a global count that did not matter; with a per-project count it would.

## Failure surface (before/after)

| Scenario                                                    | Before                   | After         |
| ----------------------------------------------------------- | ------------------------ | ------------- |
| 1 task in project A, 10 elsewhere since the last dream      | dream runs in A          | skips (1 < 5) |
| 5 tasks in A, current task not saved in history yet         | skips (blind -1 gives 4) | runs          |
| 4 tasks in A plus the current one                           | skips                    | skips         |
| 4 tasks in A plus a parallel subagent of A                  | skips                    | skips         |
| 3 Tumble tasks + 2 Claude Code sessions in A, memory shared | skips                    | runs          |
| Same, memory not shared                                     | skips                    | skips         |
| Scan of project B 1 min after a failed scan of A            | B throttled              | B scans       |

## Fix

- `executeAutoDream` takes raw history items (`DreamHistoryItem`: `id`, `ts`, `workspace`, `isSubagent`) and counts
  in `countProjectSessionsSince`: items whose `workspace` is `cwd` (`samePath` from `@tumble-code/agent-interchange`),
  not subagents, not the current task by id, `ts` after the last dream. When `sharesMemoryWithClaudeCode(cwd)`, it
  adds `listClaudeSessions({ cwd, since })`.
- `paths.ts` exports `sharesMemoryWithClaudeCode(cwd)`, the same decision `getAutoMemPath` uses (setting on, no
  explicit directory, no slug collision).
- The scan throttle is kept per memory dir.
- The call site passes `getTaskHistory()` unchanged; `countSessionsSince` is gone.

Cost of `listClaudeSessions` on the real store (2026-11-29), two calls per line:

| Project          | Sessions | ms      |
| ---------------- | -------- | ------- |
| Roo-Code         | 28       | 133-148 |
| private-things   | 32       | 157-168 |
| lids-uniform-api | 6        | 28-29   |

About 70 ms per call, synchronous, at most once per 10 minutes per project and only after the 24 h gate passes, so
nothing cheaper was written.

## Tests

`autoDream.spec.ts`, new describe "autoDream session gate counts this project's sessions": a parametrized table of
the scenarios above, observed through whether the dream asks the model, plus Claude Code sessions written in Claude
Code's layout under a temporary `CLAUDE_CONFIG_DIR`. The call-site spec now asserts the history is passed as is.

Mutations, each made red by at least one test, then restored:

| Mutation                                   | Failed |
| ------------------------------------------ | ------ |
| drop the workspace filter                  | 1      |
| drop the current-task exclusion            | 1      |
| subtract 1 as before                       | 3      |
| drop the subagent filter                   | 1      |
| drop `ts > lastAt`                         | 1      |
| never count Claude Code sessions           | 1      |
| drop `since` from `listClaudeSessions`     | 1      |
| count Claude Code sessions without sharing | 1      |
| one module-wide scan throttle              | 1      |

Gates: `vitest run core/memory` (356) plus the three Task memory-writer specs, agent-interchange suite, `tsc` in src
and agent-interchange, eslint and prettier on touched files, `pnpm knip` exit 0.

## Notes

- Only Tumble triggers the dream, at the end of a Tumble task in that workspace. Projects used only in Claude Code
  still never consolidate; a startup trigger is a separate change.
