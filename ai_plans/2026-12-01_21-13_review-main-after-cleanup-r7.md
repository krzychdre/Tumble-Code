# Review of `main` after cleanup round 7 — plan and findings

**Status:** review done and every finding fixed on `fix/review-r7-followups` (2026-12-01).
**Scope:** `df4ab25be..771822297` on `main`: 12 commits, 235 files (8 `chore/cleanup-r7` or review-fix batches,
4 follow-ups). Everything earlier is out of scope; the review of `8ceec1be9..df4ab25be` already exists in
`2026-11-30_16-30_review-recent-changes.md` and its five fix plans.

**Question:** what did these 12 commits add or change that is wrong — a defect, a behaviour change nobody asked for, a
comment that contradicts the code, a test that no longer proves anything, or a claim in a plan that the code does not
support.

**Not in scope:** style, naming, anything the fix plans explicitly left to the owner.

## Commits in scope

| Commit      | Batch                   | Production files |
| ----------- | ----------------------- | ---------------- |
| `da942e9ac` | #1416 web_fetch review  | 6                |
| `667d873e5` | #1417 cloud/bridge      | 13 (5 Python)    |
| `461ba407a` | #1418 profile keys      | 21               |
| `93f530d30` | #1419 memory/dream      | 10               |
| `2a3774e6a` | #1420 providers         | 8                |
| `845e31161` | #1422 parseJsonFile     | 2                |
| `8a81c9d87` | #1423 test mocks        | 0                |
| `ebf640cf5` | #1424 core cleanup      | 18               |
| `9df8b7418` | #1425 services cleanup  | 18               |
| `3e6a93eb1` | #1426 webview cleanup   | 9                |
| `9424de62e` | #1427 cli/cloud cleanup | 18               |
| `92ed82a09` | #1428 CI follow-up      | 0                |
| `771822297` | #1429 plans cleanup     | 0                |

## Method

Read the production diff of every commit; ignore the plan document until the code is understood, then check the plan's
claim against the code. For each suspicious hunk, in this order:

1. Read the whole function in the working tree (not the diff alone) and every caller (`search_files`).
2. Test the hypothesis against a real artifact: the spec that pins it, a one-line `node` script, a `git grep` for a
   reference that may now dangle, or the vendor docs when a protocol claim is involved.
3. Only call it a finding when the evidence exists. Otherwise write it as a question.

Severity: **high** = a user loses data, a credential, or a request fails; **medium** = wrong behaviour in a real but
narrower case; **low** = dead code, misleading comment, a test that cannot fail.

## Lanes and the hypotheses to start from

### A. Memory and dream (`93f530d30`)

- `memoryScan` now rejects on any `readdir`/read error other than ENOENT/EISDIR. Does every caller survive a rejection,
  and does the extraction path (`TaskLifecycle`) still save notes when one of several notes fails?
- `updateIndex` takes `withLockedJsonTransaction` on `MEMORY.md`; check the lock path, the timeout, and that no caller
  runs `updateIndex` inside another lock (deadlock), including `claimCheck` and the dream.
- `replaceNoteKeepingAge` compares before writing: is the comparison on the whole content (mtime is gone), and does a
  skipped write leave the verdict unremembered, as the plan claims?
- `ensureMemoryDirExists` writes `.workspace` while the prompt is built: is that on a per-request hot path, does it run
  from a read-only context, and does it fire for every subtask?
- `memoryPrompt`'s owner record: the isolated layout's dir name changes for a second workspace — does a workspace that
  already has notes keep them, and does the shared layout stay untouched?

### B. Profiles and keys (`461ba407a`, `845e31161`)

- `apiKeyEnvVarFor`: the table includes `mistral: mistralCodestralUrl`. A plain Mistral profile with no codestral URL
  should still accept `MISTRAL_API_KEY`; check the table entry and `sameKeyDestination` against the CLI's start check.
  Any provider where the base-URL field is written by `--base-url` but not listed, or listed but not written?
- Import (`importExport.ts`) and org sync: keys dropped only when provider or base URL differ; check unset vs empty vs
  provider default (`https://api.x/v1` set explicitly equals unset?).
- `renameConfig`: is the id kept, are mode bindings by id still valid, and does the webview's draft survive?
- `readProfilesSection` duplicate-id handling: the second entry is skipped and written back — is a write triggered by a
  read, and can it lose a hand-written entry?
- `parseJsonFile` (`845e31161`): the grammar scanner must not report a false position for valid JSON (numbers with
  exponents, nested escapes, BOM, CRLF). Check the BOM case and the CRLF line/column arithmetic.

### C. Providers (`2a3774e6a`)

- `requestThinks` calls `getModelParams` + `getClaudeThinking` per request: memoized or recomputed? Does it use the same
  settings object as the handler, so a mid-task switch cannot disagree (the plan's central claim)?
- `userMaxTokens`: the cap now applies to the budget path too; check the `0`/negative/NaN cases and the slider branch.
- `model-params` budget: `budget < maxTokens`; what happens for `maxTokens` between 1024 and 1280 (budget floor 1024)?
- `toStrictSchema` without the `mcp` option: any remaining caller that relied on the MCP rewrite, and the MCP snapshot.

### D. Web (`da942e9ac`)

- `assertAllowedTarget` now runs for crawl4ai: is it run before the token is sent, does it see the same URL that is
  sent, and does the direct path still run it per redirect hop (the refactor moved the name check out of `parseUrl`)?
- `embeddedIPv4`: NAT64 `64:ff9b::/96` and 6to4 `2002::/16` decoding — verify against the spec cases with a script.
- `spillPolicy` with no store: the cut result must not be mistaken for a spilled result by a later pass; check the note
  prefix and `read_artifact` hint, and the orphan deletion path in `Task.ts`.

### E. Core and services cleanup (`ebf640cf5`, `9df8b7418`)

- `RooIgnoreController` fail-closed: read into locals and assign both together — can a partial assign still leave an
  empty matcher with content?
- One `isWithin` in `pathUtils` replacing four implementations: compare each old implementation's semantics (trailing
  separator, case, `..`, prefix vs segment) with the survivor and find the call site that changes behaviour.
- `errorMessageOf` written twice → one: any caller that relied on the other's shape (non-Error thrown values)?
- `AutoApprovalHandler`: 99 lines removed. Which public members went, and does the auto-approve decision still read the
  same settings (the plan says `requiresApproval`/`approvalType` were spec-only)?
- Removed callers claimed dead: `roo-config.loadConfiguration`, `SkillsManager.moveSkill`, `providerDebugLog`,
  `McpServerManager.mcpHubInstanceId`. `git grep` each in the whole repo, including `apps/`, `scripts/`, docs.
- `boundedBody`: one reader for fetch and search. Same byte budget, same charset handling, same truncation flag?
- `McpConfigStore` mode `0o600`: does an existing 0644 file get chmodded, or only new ones?
- `code-index/manager` ENOENT: does the quiet path still report a real `.gitignore` read error?
- `McpConfigWatcher` deferral: the debounce is re-armed with the remaining guard time — can two watchers now both write?

### F. Webview cleanup (`3e6a93eb1`)

- `extensionBus` origin check: does it drop messages from a real iframe or the plan-review panel (same `window`)?
- `ChatView` module-level empty queue: any place that mutates the returned array?
- `useGroupedTasks` self-parent skip: what does a self-parented task look like in the grouped list now (hidden, or
  moved to ungrouped)?
- `MermaidBlock`/`MermaidActionButtons`: the plan claims one stale-render fix; check the removed zoom props against
  `ZoomableModal`'s own use.
- `UserFeedbackRow` + `ChatTextArea`: the `isEnhancingPrompt` guard — can the second composer still receive a message
  addressed to the first (ordering of the two listeners)?

### G. CLI, cloud package, cloud service cleanup (`9424de62e`, `667d873e5`)

- `loopback-callback`: the 400 answer path for a malformed target — is the server closed and the promise settled?
- `jwt_issuer`: `JWT_ALGORITHM=RS256` without a key pair now fails at start. Does `settings.py` validate the pair, and
  does HS256 still work unchanged? Does the deployment's compose file ship the pair?
- `TelemetryClient`: queue on any non-`CloudAPIError`; the event is then re-sent later — is it dropped or duplicated on
  a retry after a `TimeoutError`?
- `CloudService`: `_instance` assigned after `initialize()` — a concurrent `createInstance` now starts two instances?
  Check the callers.
- `permissions.ts`: 9 of 11 keys removed as unreachable under `bypass`. Is any of them reachable under `allow`/`ask`,
  or via the settings UI that still writes them?
- `sio.py`: the command rate limiter (`60/min` per account) and `_ownership_refusal`; check that `task:join` and
  `task:command` answer the new strings, and that `live.js` maps every one of them.
- `retention_service`: `apply_sweep` loses its `plan` parameter — does the sweep still use the per-org policy?
- `share_service.forget_tasks`: the hub entry is dropped on delete; a task re-registered by a still-open window?
- `web_tasks._delete_blocked`: a live task redirects; the bulk delete path still deletes live tasks (declared, check).

### H. Test-only commits and plans (`8a81c9d87`, `92ed82a09`, `771822297`)

- `8a81c9d87`: mocks keep the real exports — the spec now tests the real module; does anything still isolate the code
  under test?
- `92ed82a09`: 12 lines removed from `webviewMessageHandler.readFileContent.spec.ts`. Which assertions went, and is the
  behaviour still covered anywhere?
- `771822297`: the archive rule requires rewriting references to moved plans. `git grep` every moved file name across
  code, `docs/`, `AGENTS.md` and the remaining plans; also check the two `ai_plans/*.md` files that keep a
  non-zero diff in this commit (`2026-11-12_r6-bugfixes.md` changed content, not only its path).

## Checks to run at the end

- `pnpm check-types` (workspace-wide), ESLint on the touched files.
- `pnpm knip` per the repo rule.
- Targeted specs per lane (memory, config, api/transform, web, cloud, webview) — one lane at a time, `--maxWorkers=2`,
  to avoid the CPU overload the parallel helpers cause.
- `node scripts/check-changesets.mjs`.

## Findings

| #   | Severity | Commit      | Where                                                              | What                                                                                                                                                                          |
| --- | -------- | ----------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | critical | `3e6a93eb1` | `webview-ui/src/utils/extensionBus.ts:51`                          | The new `event.source` guard drops every message the host sends.                                                                                                              |
| 2   | high     | `ebf640cf5` | `src/core/webview/messageHandlers/filesAndCheckpoints.ts:105`      | The file preview lost the symlink check; a link in a chat message can read outside the workspace.                                                                             |
| 3   | medium   | `93f530d30` | `src/core/memory/paths.ts:203`, `memoryPrompt.ts:193`              | The system prompt can now reject when the memory dir is not readable.                                                                                                         |
| 4   | medium   | `9df8b7418` | `src/services/mcp/McpConfigWatcher.ts:69-76`                       | The class docstring still says an event inside the write guard "is dropped"; the code defers it.                                                                              |
| 5   | medium   | `771822297` | `ai_plans/README.md:44-64`, `src/core/task/thinkingHistory.ts:13`  | Plans were moved to `archive/2026-11/` and the references were not rewritten, against the README's own archive rule. Seven links in the README and one code comment are dead. |
| 6   | medium   | `9df8b7418` | `src/services/web/boundedBody.ts:63-70`, `WebSearchService.ts:160` | A search reply of exactly 2 MB is now an error (`>=` in the shared reader, `>` before).                                                                                       |
| 7   | low      | `845e31161` | `packages/core/src/fs/parseJsonFile.ts:27-34`                      | A UTF-8 BOM makes a valid file report "unexpected character at line 1 column 1".                                                                                              |
| 8   | low      | `9df8b7418` | `src/services/web/boundedBody.ts:29-40`                            | The non-stream fallback decodes `response.text()` and then re-decodes the same bytes with the page's charset.                                                                 |
| 9   | low      | `9424de62e` | `packages/cloud/src/CloudService.ts:449-453`                       | Two concurrent `createInstance` calls both pass the "already created" check and both initialise; the first instance leaks.                                                    |
| 10  | low      | `461ba407a` | `src/core/config/importExport.ts:169-176`                          | An imported profile can be stored without an `id`, and the profile it replaces is dropped with its secrets orphaned in the file.                                              |
| 11  | low      | `93f530d30` | `src/core/memory/autoDream.ts:275-287`                             | `changedMeanwhile` treats a note deleted meanwhile (ENOENT) as a failed run and aborts the whole dream.                                                                       |

### 1. Every host message is dropped in VS Code (critical)

`dispatch` now starts with:

```ts
if (event.source && event.source !== window) {
	return
}
```

VS Code does not post into the page's own window. The outer frame of a webview
(`resources/app/out/vs/workbench/contrib/webview/browser/pre/index.html`) writes the extension's HTML into a nested
iframe and forwards each host message with `target.contentWindow.postMessage(data.message, window.origin, ...)`
(line 1339; the queued variant is line 1221). The same file shadows the inner frame's view of its parent
(`window.parent = window; window.top = window`, from `getVsCodeApiScript`), but that assignment does not change
`event.source`: it stays the outer frame's `WindowProxy`, so `event.source !== window` is true and every message is
discarded.

Reproduced in Chromium against the same topology (nested iframe, `sandbox="allow-same-origin allow-scripts"`, the
`window.parent = window` shadowing, then a post from the outer frame): `sourceIsOwnWindow=false`, so the new guard
drops it. `webview-ui/src/utils/__tests__/extensionBus.spec.ts` stays green because every spec dispatches
`new MessageEvent("message", { data })` with no `source`, which is `null` — exactly the case the guard lets through.
The comment above the guard ("A post with no source is trusted (the host's own posts…)") states the opposite of what
the host does.

Blast radius: `dispatch` is the only window listener (pinned by `extensionBus.single-listener.spec.ts`), so
`ExtensionStateContext` receives nothing — no state, no stream, no asks. The installed 1.3.0 was built at 11:34,
before this commit, so the owner has not seen it yet.

The check the commit wanted is `event.source !== window.parent`… which is also wrong after the shadowing. A source
check cannot work here; if one is needed at all, compare `event.origin` with `window.origin` and keep the no-source
case.

### 2. The chat file preview reads through a symlink (high)

`readFileContent` replaced `isPathOutsideWorkspace(absPath)` with `!isPathWithin(absPath, cwd)`. The old predicate
checked the path _and_ `realPathOf(path)`; the new one compares resolved-but-not-real paths, so a symlink that lives
inside the cwd and points elsewhere passes. `docs -> /etc` shipped in a cloned repository, and a chat message with
`[x](docs/passwd)`, is enough to show `/etc/passwd` in the panel. The docstring of `isPathOutsideWorkspace` names this
exact case ("a symlink in the workspace that points elsewhere (`docs -> /etc`…)"), and the commit dropped the guard to
make worktree tasks work. The traversal spec still passes because it only exercises `..` and absolute paths.

Fix: keep the cwd as the container but resolve symlinks too — `isPathWithin(realPathOf(absPath), realPathOf(cwd))`.

### 3. A throw from `projectOwner` breaks the system prompt (medium)

`getAutoMemPath` → `memorySegmentsFor` → `isolatedProjectName` → `projectOwner` does a synchronous
`readFileSync(projectDir/.workspace)` and rethrows anything but `ENOENT`. `loadMemoryPrompt` calls
`ensureMemoryDirExists(cwd)` (which catches its own errors) and then `getAutoMemPath(cwd)` outside any `try`, so an
`EACCES`/`EIO` on that one file rejects the prompt build — a network volume or a sync client holding the file is the
scenario 1.1 of the same commit was written for. Before the change nothing in that path read the filesystem.

### 4. `McpConfigWatcher` docstring contradicts the code (medium)

The class comment still says "events while `isWriteGuardUp(filePath)` holds for that file are dropped, because they
are the echo of the hub's own write"; `debounce` now defers them by `WRITE_GUARD_MS + DEBOUNCE_MS`. The docstring was
not updated with the behaviour.

### 5. The archive rule was not followed (medium)

`ai_plans/README.md` requires rewriting every reference to a moved plan in the same commit. `#1429` moved 52 plans and
left seven links in that README pointing at the top level (five of them were valid before, two were already stale), and
`src/core/task/thinkingHistory.ts:13` still says `ai_plans/2026-11-29_claude-thinking-signatures.md`, which now lives
in `ai_plans/archive/2026-11/`.

### 6. A search body of exactly the cap is refused (medium)

`readBodyCapped` appends the chunk and then tests `received >= budget`, so a reply of exactly
`MAX_SEARCH_RESPONSE_BYTES` reports `stoppedEarly`; `SearxngBackend.readBoundedBody` turns that into
"returned more than … bytes" where the old code only failed on `received > MAX` (both the streamed and the
`response.text()` branch). Off-by-one at the boundary, introduced when the two readers were merged.

### 7-11. Low

- `parseJsonFile` has no BOM handling: `JSON.parse` rejects a BOM too, so nothing regresses, but the message points at
  "line 1 column 1 … unexpected character" for a file whose only problem is the BOM (reproduced).
- The non-stream fallback in `readBodyCapped` decodes with UTF-8 (`response.text()`), re-encodes, and decodes again
  with the declared charset — double decoding for fetch mocks and polyfills only.
- `CloudService.createInstance` used to assign `_instance` before awaiting, so a second concurrent call threw. Now both
  calls initialise and the first instance is dropped unclosed.
- `importExport`: `let id = profile.id` keeps an imported id that no local profile holds; a same-named local profile is
  then replaced and its secrets stay in the file under an id nothing refers to.
- `changedMeanwhile` re-reads both notes with `fs.readFile`; a note archived by another window in that window rejects
  the pair and, through `decidePair`, the whole run.

## Checked and correct

`isPathWithin` matches the four predicates it replaced on POSIX and Windows (`path.win32.relative("C:\\WS","c:\\ws\\a")`
→ `"a"`, `/ws` vs `/ws2` → `…/ws2/a`); `RooIgnoreController` now keeps the rules it already had on a re-read error
(the first load still has none — same as before); the unsaved-spill notice does not start with `"[Tool result:"`, so
`extractArtifactNotice` and `toolResultPruner.isAlreadyReduced` cannot mistake it for a spilled result;
`AbortSignal.timeout` rejects with a `DOMException` that _is_ `instanceof Error` in Node, so the new telemetry queue
condition works; `settings.py` and `jwt_issuer.py` agree on HS\*/RS\*; `holdConsolidationLock` releases before the
rollback rewinds the mtime; `delete_tasks` → `registry.forget_tasks` keeps `_task_state`/`_task_sid` consistent with
`live_tasks`.

## Fixes on `fix/review-r7-followups`

| #   | Fix                                                                                                                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `dispatch` refuses on `event.origin` instead of `event.source`; a source cannot identify the host, an origin can.                              |
| 2   | The preview compares `realPathOf(absPath)` with `realPathOf(cwd)`, so a link inside the cwd cannot reach outside it.                           |
| 3   | `projectOwner` treats every read failure as "no recorded owner" (debug for ENOENT, warn otherwise) instead of rejecting the prompt build.      |
| 4   | The `McpConfigWatcher` docstring describes the delay the code applies.                                                                         |
| 5   | Every dead plan path was repointed after the move: 7 links in `ai_plans/README.md` and 54 references in `src`, `apps`, `packages`, `docs`.     |
| 6   | The shared reader reports `stoppedEarly` only past the cap, and probes one chunk to tell "exactly the cap" from "more"; the text stays capped. |
| 7   | `parseJsonFile` strips a leading BOM before parsing.                                                                                           |
| 8   | The no-stream fallback decodes `arrayBuffer()` once with the declared charset.                                                                 |
| 9   | `CloudService.createInstance` shares an in-flight start and clears it in `finally`, so a failed start can be retried.                          |
| 10  | An imported profile without an id gets one from `generateId()`.                                                                                |
| 11  | `changedMeanwhile` skips a pair whose note was archived meanwhile instead of aborting the run.                                                 |

Each fix has a test that fails without it, except 4 and 5, which are a docstring and path rewrites.

## Checks

- `pnpm check-types`: 11 of 11 tasks.
- `cd src && npx vitest run core/memory core/config core/webview/__tests__/webviewMessageHandler.readFileContent.spec.ts services/web services/mcp/__tests__/McpConfigWatcher.spec.ts --maxWorkers=2`: 37 files, 791 tests.
- `cd webview-ui && npx vitest run src/utils/__tests__ src/components/chat/__tests__/ChatTextArea.spec.tsx --maxWorkers=2`: 24 files, 391 tests.
- `cd packages/cloud`: `CloudService.test.ts` and `CloudService.environment.spec.ts`, 38 tests. `cd packages/core`: `src/fs`, 3 files, 30 tests.
- ESLint on every touched file and Prettier: clean. `pnpm knip`: exit 0, one configuration hint.

## Note for the owner

Finding 1 made the panel unusable in any build after `3e6a93eb1`; the installed 1.3.0 predates it. No spec reproduces
VS Code's nested-frame post, so one release build and a manual look at the panel is worth more than the specs above.
