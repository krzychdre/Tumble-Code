# Cleanup round 7 — whole-repo audit

Date: 2026-12-01. Base: `main` @ df4ab25be. Method: five read-only audits (src/core; src/api + src/services;
webview-ui + src/shared; apps/cli + packages; self-hosted-cloudapi + scripts), then a manual pass over the
result: every item below was read in the code before it was written down. Round 1–6 findings and the open list
in `2026-11-30_16-30_review-recent-changes.md` are excluded.

The question behind the audit was also "did a hostile agent leave something here". Answer: nothing proving
intent. No `eval`, no `new Function`, no foreign host, no network call outside the configured provider or cloud
URL, no disabled test suite, no `skip` added to a real check, no secret written world-readable except
`mcp_settings.json` (S1). What does look misplaced is a set of comments that contradict the code next to them
and a set of guards that cannot fire; those are listed as they are, with the code deciding.

## Branches

| Branch | Scope | ΔLOC | Risk |
|---|---|---|---|
| `chore/cleanup-r7-core` | src/core + src/shared: `.rooignore` fail-open, one duplicated type, dead members, checkpoint delete | −110 | low |
| `chore/cleanup-r7-services` | src/services + src/api: MCP file mode, `.gitignore` ENOENT, dead API, one reader helper, charset, proxy base URL | −150 | low-med |
| `chore/cleanup-r7-webview` | webview-ui: unstable snapshot, second composer, dead prop/branch, retry origin, debug logging, stale diagram, refresh state, self-parent | −90 | low-med |
| `chore/cleanup-r7-cloud` | apps/cli + packages + self-hosted-cloudapi: crash on a malformed callback, poisoned singleton, dropped timeouts, dead exports, RS256 fallback, bulk-delete chunking | −120 | low-med |

## SECURITY

1. **`mcp_settings.json` is 0644 while it holds credentials.** `McpConfigStore.getGlobalPath` creates the stub
   with `fs.writeFile(..., { flag: "wx" })` and `write()` calls `safeWriteJson(filePath, config, { prettyPrint: true })`.
   Every server's `env` block and remote `headers.Authorization` live in that file. `safeWriteJson` already takes
   `mode` (every other secret file in the repo passes `0o600`). Fix: `mode: 0o600` in both places.
2. **The webview CSP still allows a retired provider.** `WebviewHtml.ts:69` hardcodes `https://api.requesty.ai` in
   `connect-src`; `provider-registry.ts:99` marks `requesty` retired and no webview code names it. Fix: drop it and
   the two spec assertions that pin it.
3. **RS256 falls back to the HMAC secret.** `jwt_issuer.get_jwt_key` returns `jwt_private_key or jwt_secret` and
   `get_jwt_verify_key` the same with the public key, while `config/settings.py:231` validates `JWT_SECRET` only for
   `HS*`. `JWT_ALGORITHM=RS256` with no key pair starts, then fails every sign-in or verifies nothing. Fix: require
   the pair in the validator and drop the `or` fallbacks.
4. **A malformed request target kills the CLI during sign-in.** `loopback-callback.ts:146` runs
   `new URL(request.url ?? "/", ...)` outside a try; `GET //[ HTTP/1.1` throws a `TypeError` inside the server
   callback and the process exits. Fix: catch and answer 400.
5. **A non-JSON error body destroys the error.** `CloudAPI.handleErrorResponse` calls `response.json()` and, on
   failure, `response.text()` — the body is already consumed, so `text()` rejects with "Body is unusable", the
   `CloudAPIError` is never built, and the caller loses status and body (an HTML 502 from a proxy). Fix: read
   `text()` once and `JSON.parse` inside a try.
6. **The webview message bus accepts any `message` event.** `extensionBus.dispatch` has no `event.source` check, so
   any script in the page can drive `{type:"invoke"}` / `{type:"action"}`; two call sites send with a wildcard
   target. No iframe exists today, so this is hardening: `if (event.source !== window) return`, and send through
   `vscode.postMessage`.

## BUGS

1. **`.rooignore` fails open when the file cannot be read.** `loadRooIgnore` resets `ignoreInstance` *before*
   reading and assigns `rooIgnoreContent` inside the try, so a read error leaves an empty matcher with a truthy
   content string and `validateAccess` allows everything. Fix: read into locals, assign both together.
2. **"No `.gitignore`" is reported as a code-index error.** `code-index/manager.ts:555` reads the file with no
   existence check; `ENOENT` — the ordinary case — is logged at `error` and shipped as `CODE_INDEX_ERROR` with a
   stack on every service recreation. Fix: return quietly on `ENOENT`.
4. **The empty chat screen re-renders forever.** `ChatView.tsx:95` reads
   `useExtensionSelector((s) => s.messageQueue) ?? []`; the fallback allocates a new array per `getSnapshot()`,
   which is exactly what `useExtensionSelector` documents as fatal, and the field is absent when no task is
   running. `useTaskSearch.ts:14` already avoids this with a module constant. Fix: a module-level empty array.
5. **Every mounted composer answers `enhancedPrompt`.** `ChatTextArea.tsx:89` inserts the enhanced text into
   whichever textarea the handler finds; `UserFeedbackRow` mounts a second composer, so enhancing from the
   composer while editing a message writes into the row's editor and steals focus. `isEnhancingPrompt` is set by
   the asking instance and never used as a guard. Fix: ignore the message when this instance did not ask.
6. **A failed cloud start poisons the singleton.** `CloudService.createInstance` assigns `_instance` before
   `await initialize()`; on failure `hasInstance()` is false, `instance` is broken, and the next
   `createInstance` throws "already created". Fix: assign after `initialize()` resolves.
7. **Telemetry timeouts are dropped.** `TelemetryClient.post` queues only `TypeError … "fetch failed"`;
   `AbortSignal.timeout` rejects with a `TimeoutError` `DOMException`, so a slow network loses the event while
   `capture()` logs "already queued". Fix: queue when there is no HTTP answer (`CloudAPIError` means the request
   reached the server).
8. **The OpenRouter model list ignores a custom base URL.** `getOpenRouterModels(options?)` reads
   `options?.openRouterBaseUrl`, but `modelSourceRegistry` passes `{ provider: sourceId }` for `openrouter`, so a
   profile with `openRouterBaseUrl` chats through the proxy and lists models from `openrouter.ai`. Fix: pass the
   configured base URL in `modelSourceRegistry`.
9. **Every deleted task logs a checkpoint failure.** `ShadowCheckpointService.deleteTask` deletes branch
   `roo-<taskId>`, which nothing creates (`git.init` at `:233` commits on the default branch), in
   `<globalStorage>/checkpoints/<hash>` which usually no longer exists. `TaskHistoryGateway` catches and logs it
   for every deletion after three git spawns. The real removal is `fs.rm(getTaskCheckpointsDir(taskId))` two lines
   later. Fix: delete `deleteTask`/`deleteBranch`/`workspaceRepoDir`/`hashWorkspaceDir` and the call.
10. **Chat file previews are dead in worktree tasks.** `filesAndCheckpoints.ts:103` resolves against the task cwd
    and then asks `isPathOutsideWorkspace`, which compares against `vscode.workspace.workspaceFolders`. Fix: judge
    containment against the task cwd, keep the workspace test as a second clause.
11. **A GET starts link expiry.** `settings_service.get_extension_settings` calls `get_or_create_org_settings`; the
    column defaults to 30, so the first client that opens the extension settings turns "links never expire" into
    "links expire in 30 days", silently. Needs an owner decision (change the column default, or create the row
    lazily on write). Reported, not changed in this round.
12. **`apply_sweep(plan=…)` cannot honour its argument.** `retention_service.py` re-derives the telemetry cutoff
    from `now` instead of the plan, and no caller passes a plan. Fix: drop the parameter.
13. **Web fetch drops the declared charset.** `WebFetchService` splits the content type down to the media type and
    `readUpTo` always decodes UTF-8, so a `charset=iso-8859-2` page reaches the model as replacement characters.
    Fix: keep the charset and decode with `TextDecoder`, UTF-8 on an unknown label.
14. **A user edit inside the 600 ms write guard is dropped.** `McpConfigWatcher` returns instead of arming the
    debounce when the guard is up, so a second window (or the CLI) saving `mcp_settings.json` just after the hub
    wrote it loses that save. Fix: defer by the remaining guard time.

## SIMPLIFY (verified dead or duplicated)

1. `src/shared/WebviewMessage.ts` is a one-line copy of `ClineAskResponse`, imported by three `src/` files, while
   `packages/types` exports the same type.
2. `ChatView` re-exports `MAX_IMAGES_PER_MESSAGE` from `useChatHostMessages`, which creates a
   `ChatView → ChatTextArea → ChatView` cycle; `ChatTextArea` and `UserFeedbackRow` can import the hook directly.
3. `ChatTextArea`'s `sendingDisabled` prop is passed by `ChatView` and never destructured.
4. `webview-ui/components/modes/modeGroups.getGroupName` is `@shared/modes.getGroupName`.
5. `MermaidActionButtons`' zoom branch (`showZoomControls`, `onZoomIn/Out`, `zoomLevel`, `onClose`) is passed by
   nobody; `ZoomControls` is still used by `ZoomableModal`.
6. `CodeIndexOrchestrator` subscribes to `onDidStartBatchProcessing` with an empty handler and computes two
   counters in the finish handler that nothing reads.
7. `AutoApprovalHandler.checkRequestLimit`/`checkCostLimit` differ only in the measured value; the result's
   `requiresApproval`/`approvalType`/`approvalCount` are read only by the spec.
8. `RooProtectedController`: `getProtectedFiles`, `annotatePathsWithProtection`, `getProtectionMessage`,
   `getProtectedPatterns`, `getInstructions` are spec-only or uncalled, and `".rooprotected"` is registered with
   the comment "For future use".
9. `roo-config.loadConfiguration` (40-line doc, page-long spec) has no production caller; rules go through
   `RooDirectoryResolver`.
10. `SkillsManager.moveSkill` has no production caller and contradicts `createSkill`, which keeps mode info in
    frontmatter.
11. `McpServerManager` writes `mcpHubInstanceId` to global state; nothing reads it.
12. `packages/cloud`: `CloudAuthService.hasOrIsAcquiringActiveSession` (two implementations) and
    `RetryQueue.getStats`/`QueueStats` are test-only.
13. `packages/core/debug-log`: `providerDebugLog` has no consumer.
14. `isWithin` exists four times with two semantics (`pathUtils`, `RooProtectedController`,
    `RooIgnoreController`, `agent-interchange/plans`) — one predicate in `pathUtils`.
15. `errorMessageOf` is written twice, identically (`ErrorReporter`, `ExchangeRecorder`).
16. `WebFetchService.readUpTo` and `WebSearchService.readBoundedBody` are the same bounded reader.
17. `fetchers/openrouter.ts` hardcodes six per-model `maxTokens` overrides as consecutive `if`s; the file already
    shows the table shape eleven lines later.
18. `apps/cli/lib/utils/permissions.ts`: 9 of the 11 `ALLOW_PERMISSION_SETTINGS` keys are unreachable — `bypass`
    approves before any toggle is read.
19. `self-hosted-cloudapi`: six `dialect_insert(db)` call sites guard a `None` that the two supported dialects
    cannot return, and each guard re-introduces the select-then-insert race the comments say was fixed; ten other
    sites already assume non-`None`.
20. `apps/cli/commands/cli/doctor.ts` restates `PRODUCTION_CLOUD_API_URL` from `packages/cloud/src/config.ts`.
21. `SimpleInstaller.installMcp` writes the parameter-merge block twice, interpolates the key into a `RegExp`
    unescaped and passes the value as a replacement string (`$&` injects match text).
22. `WorktreesView` keeps six `console.log`s in production paths and polls `git` every 3 s for as long as the
    settings tab is mounted.

## Needs the owner's decision (not changed)

- `messageEdits.findNextCheckpoint` doc says "after the message", four call-site comments and the user-facing
  string say "before". Either the rewind picks the wrong checkpoint or four comments lie.
- `useGroupedTasks` does not skip a task whose `parentTaskId` equals its own id (a self-parent disappears from the
  grouped list). Data-corruption only.
- `agent-interchange/plans.ts` declares `requireOpenedPathVerification` and the spec passes it; nothing reads it
  and `openedFileIsContained` always verifies.
- `self-hosted-cloudapi/realtime/sio.py`: `extension:register` creates a project row per distinct workspace path
  with no cap.
- `MermaidBlock` render race, `LiteLLM` refresh status set from the cache, `useGroupedTasks`, and `web_tasks`
  bulk delete's unbounded `IN` list were reported by the audits but not re-read here; they stay open.

## Execution

One branch per workspace, stacked off `main`, file-disjoint. Scoped tests per workspace only. A changeset is
added only for the batch if a user-visible behaviour changes (chat preview in worktrees, 30 s telemetry events
surviving a slow network, enhanced prompt in a second composer, OpenRouter model list behind a proxy).
