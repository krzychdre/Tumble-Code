# Review fixes: cloud web UI and bridge (review section 4)

Source: `ai_plans/2026-11-30_16-30_review-recent-changes.md`, section 4, refs at df4ab25be. Branch
`fix/review-cloud-bridge`.

## 4.1 Unknown mode slug reaches `rules-${mode}` (high)

Problem. A mode slug from a follow-up suggestion is written by the model and reaches the mode switch unchecked:

- web UI: `live.js:550` -> bridge `commandHandlers.ts:50` -> `Task.submitUserMessage` (`Task.ts:1414-1420`), which calls
  `provider.handleModeSwitch(mode)` for the focused task and `provider.setMode(mode)` for a background task;
- VS Code panel: `useChatComposer.ts:373` (`suggestionModeToSwitch`) -> `{ type: "mode" }` -> `promptsAndModes.ts:18`
  -> `handleModeSwitch`;
- CLI: `ask-dispatcher.ts:492` and `useTaskSubmit.ts:407`, the same `{ type: "mode" }` message.

The review names only the web path; the panel and the CLI carry the same string, and with `alwaysAllowModeSwitch` no
click is needed. `ModeProfileBinding.handleModeSwitch` stored any slug as the task and global mode, and
`RooDirectoryResolver.ts:80` joins `rules-${mode}` into a path, so `../..` leaves `.roo` and the files under the
resolved directory are read into the system prompt.

Fix. The two places that write a mode check it exists:

- `ModeProfileBinding.handleModeSwitch` (every `{ type: "mode" }` message, the bridge's focused route, the tools):
  an unknown slug (`getModeBySlug` with the custom modes, as `restoreForHistoryItem` does) is logged, the webview is
  re-pushed so its optimistic mode selector returns to the real mode, and nothing is stored.
- `ModeProfileQueries.setMode` (its only caller is the bridge's background route): an unknown slug, checked against
  `getModes()` (built-ins + custom), is logged and not stored.

Neither throws, so `submitUserMessage` still delivers the user's text, in the current mode. What the user sees: the
answer is sent, the mode selector stays on the current mode.

Bridge schema (`packages/types/src/cloud.ts:425`) left as `z.string()`. A slug format exists
(`packages/types/src/mode.ts:97`, `/^[a-zA-Z0-9-]+$/`), but a schema refusal drops the whole command, the user's text
included, and the check above already covers the bridge.

Tests.

- `ClineProvider.modeProfileBinding.spec.ts`: "an unknown mode is not set on the task or the panel, and the panel is
  re-pushed" (focused route, webview, CLI).
- `ModeProfileQueries.spec.ts`: `setMode` persists a known built-in and a known custom slug (parametrized), ignores
  `../../etc` (background route).

Mutation. Both guards turned into `if (false && ...)`: the two new tests failed (2 failed, 53 passed); restored.

## 4.2 Bridge outside the rate limit, BridgeBusy answered "forbidden" (medium)

Problem. `rate_limit.py:58` returns no endpoint for a mount, so the bridge is exempt from the HTTP limit; every
`task:command` opens database sessions (`sio.py` `_browser_session_live`, then the ownership query). Past
`USER_SESSIONS_MAX`/`USER_WAITING_MAX` (`sio.py:84`), `_user_owns_task` caught `BridgeBusy` and returned False, so the
owner's own join and command were answered "forbidden".

Fix (`self-hosted-cloudapi/src/realtime/sio.py`).

- `USER_COMMANDS_PER_MINUTE = 60` per account, all its tabs together, with the moving-window limiter of `limits`
  (the library slowapi already uses; now a declared dependency in `pyproject.toml`/`uv.lock`). Checked before any
  database work; a refused command gets `{"error": "rate limited"}`.
- `_user_owns_task` became `_ownership_refusal`, which returns the refusal reply: `"busy"` for `BridgeBusy`,
  `"forbidden"` otherwise, None for the owner. Used by `task:join` and `task:command`.
- `live.js` maps the two new replies to "Server busy, try again" and "Too many commands, try again in a minute" in a
  table next to "Extension offline".

Tests (`tests/test_bridge.py`).

- `test_a_busy_account_is_told_busy_not_forbidden`: a flooded account's join and command get "busy". The flooding
  setup is a shared `flooded()` context manager, also used by the existing pool test.
- `test_an_account_sends_at_most_its_commands_a_minute`: 60 commands from two tabs pass, the 61st from either tab is
  refused, another account still passes. The autouse fixture resets the limiter's storage.

Mutation. Limiter check disabled and the busy reply changed to "forbidden": both tests failed (2 failed, 63 passed);
restored.

## 4.3 One ack timeout aborts the replay of every task (medium)

Problem. `BridgeOrchestrator.ts:327-343` wrapped the replay of all live tasks in one try/catch, so the first ack
timeout stopped every task after it until the next connect.

Fix. The try/catch is per task: a task whose ack times out stops at that message (later messages and its state are
not sent), and the next task is replayed. No replay cursor: the server's `task:event` handler acks with nothing
(`on_task_event` returns None), so there is no "what I have" to resume from.

Test (`BridgeOrchestrator.test.ts`): "stops a task whose ack timed out and still replays the next task"; the fake
socket's `timedOutTasks` rejects acked emits of the named task.

Mutation. `return` added in the catch (the old behaviour): the new test failed; restored.

## 4.4 Low

(a) Delete of a live task. `POST /app/tasks/{id}/delete` (`web_tasks.py:266`) deleted a live task; the condition
existed only for the template (`web_tasks.py:225`). Now one function, `_delete_blocked(user_id, task_id)`, feeds the
template and the handler; the handler keeps a live task and redirects to its page, where Delete is disabled with
"Stop the task before deleting it".

Test (`tests/test_web_tasks.py`): `test_delete_task_keeps_a_live_task`. Mutation: the handler check disabled, the test
failed; restored.

(b) `_task_state` growth (`realtime/hub.py:207`). Confirmed in a narrower form: entries are already dropped when the
window that streamed the task detaches (`detach`), so they grow only for as long as one window stays connected. A
finished task's snapshot is kept on purpose: it is the header of a task still open in that window (`instance()`), and
the client sends no "task closed" event. The one end the server does see is a delete: `delete_tasks`
(`share_service.py`, used by the task page, the bulk delete and the retention sweep) now calls
`registry.forget_tasks(owned)`, which `detach` also uses.

Test: `test_delete_task_removes_task_messages_and_share` also checks the deleted task's snapshot and window are gone.
Mutation: the `forget_tasks` call removed, the test failed; restored.

## Not done

- Org check in `task_owner` (`task_access.py:36`) and `plain_title` keeping HTML tags: left as they are, per the task.
- `task:join` also opens database sessions and is not rate limited; only `task:command` was in scope.
- The list's bulk delete (`/app/tasks/bulk-delete`) still deletes a selected live task, and `include_subtasks` deletes
  live subtasks under a stopped parent; the list's checkboxes do not exclude live rows, so the rule for a bulk
  selection is the owner's call.

## Rollout

The api Docker image must be rebuilt and redeployed for 4.2 and 4.4 to go live. 4.1 and 4.3 ship with the next
extension/CLI release.
