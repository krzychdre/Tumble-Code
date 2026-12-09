# Start a session in a project from the cloud web page

Status: done on branch `feat/web-start-session` (stacked on `feat/web-prompts-reach-editor`).
Related plans: `2026-12-09_18-20_web-prompts-reach-editor.md` (prompts typed on the web page reach the task; this branch builds on its `clientKind` registration).

Touched:

- `packages/types/src/cloud.ts` (`TaskBridgeCommandName.StartTask` and its schema)
- `packages/cloud/src/bridge/commandHandlers.ts`, `types.ts` (`BridgeProvider.startTask`), `src/extension/bridge.ts`
- `self-hosted-cloudapi/src/realtime/hub.py` (`windows`), `sio.py` (`project_windows`, `start_task`, `_first_save`)
- `self-hosted-cloudapi/src/routers/web_projects.py` (`POST /app/sessions`), `web_tasks.py`, `src/web/presenters/new_session.py`
- `self-hosted-cloudapi/src/web/templates/_new_session.html`, `tasks_list.html`, `project_detail.html`, `static/app.css`

## Request

The owner wants to start a session from the web GUI in a project that is already on the list.

## Design

A session needs an agent running on the owner's machine, so it starts in a window that is connected to the bridge
and has one of the project's folders open:

1. The window registers its `clientKind` (first branch). The server maps each VS Code window to the project of its
   folder with the existing binding (`project_id_for_folder`, the window's org claim); the newest window of a project
   wins (`sio.project_windows`).
2. `POST /app/sessions` (`project`, `text`) checks the reader may see the project, picks that window, chooses the task
   id itself (a UUID) and relays `start_task` to it. It waits (at most `START_TIMEOUT_S`, 15 s) until the task's first
   message is stored, which is what creates the task row and its project (`on_task_event` resolves the future after
   the save), then redirects to `/app/tasks/<id>`, the live page. Errors go back to the project page:
   `no_prompt`, `no_window`, `not_started`.
3. The extension creates the task in the sidebar with that id (`provider.createTask(text, ..., { taskId })`), as a
   prompt typed there; a task running in the sidebar goes on off screen. The prompt is the task's first message, so it
   shows in the panel as typed.
4. The CLI never gets `start_task`: it is a single-task terminal, `createTask` there closes the running task, and its
   transcript has no notion of a task started under it.

UI: the task list has a "New session" button (a `<details>`) with a project select listing only projects with an open
VS Code window; a project's page has the same form with the project fixed and names the folder of the window. With no
window, both say to open the project's folder in VS Code. One macro (`_new_session.html`) renders both.

## Tests

- `test_projects.py`: the session opens in the project's VS Code window (not the CLI on the same folder, not a VS Code
  window on another project), the prompt is trimmed, the redirect names the started task, which belongs to the
  project; `no_prompt`, `no_window`, `not_started` (the window never answers); another user's project is a 404; the
  form lists only projects with an open VS Code window.
- `commandHandlers.test.ts`, `BridgeOrchestrator.test.ts`: a relayed `start_task` passes the schema and reaches
  `provider.startTask`; `bridge.spec.ts`: the window registers as `vscode` and creates the task in the sidebar under
  the server's id.
- `test_route_table.py` lists the new route; `test_web_and_share.py` now attaches its window before registering it,
  as the server does (its detach used to leave a registered window behind for later tests).
- Mutation checks (each turned a test red, then restored): CLI windows allowed in `project_windows`, `_first_save`
  dropped, the prompt not trimmed.

## Notes

- A window built before this change does not register `clientKind`, so it is not offered until it runs the new build.
- The request holds its web database session while it waits for the first message (at most 15 s); it only read
  rows, so it blocks no writer.
