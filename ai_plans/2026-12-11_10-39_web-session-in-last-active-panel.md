# A session started from the web page opens in the sidebar - investigation & fix

Status: done on branch `fix/web-session-in-last-active-panel`.
Related plans: `2026-12-09_18-40_web-start-session.md` (the web page starts a session in a VS Code window).

Touched:

- `src/extension/bridge.ts` (`bridgeProvider.startTask`)
- `src/extension/__tests__/bridge.spec.ts`

## Problem

The owner starts a session from the web page and works in a Tumble Code editor tab. The session always shows in the
sidebar, even when they click it in the editor tab's history.

## Root cause

`startTask` in `src/extension/bridge.ts` always called `createTask` on the sidebar provider, so the task lived in the
sidebar's `TaskSlot`. Clicking it in an editor tab runs `ClineProvider.showTaskWithId` there, which finds the live
task in another panel (`panelRegistry.findTaskHost`) and shows and reveals it in that panel instead of rebuilding a
second `Task` with the same id. That rule is correct; the task was simply started in the wrong panel.

## Fix

`startTask` creates the task in `panelRegistry.getLastActiveInstance()` (the panel the user was in last, sidebar or
editor tab), falling back to the sidebar provider when no panel was ever shown. As before, a task running in that
panel goes on off screen. No focus or reveal: the web page shows the live view.

Not changed: moving a live task from one panel to another when it is clicked elsewhere (a `Task` is bound to its
provider through `providerRef` and the provider's event listeners), and the web Resume button for a stopped task that
is no longer live, which still opens in the sidebar (`resumeTask` fallback).

## Tests

- `bridge.spec.ts`: with an editor tab registered and activated last, `startTask` creates the task there and not in
  the sidebar; with no panel registered it still goes to the sidebar (existing case). The shared `createTask` mock is
  now cleared before each test.
- Mutation check: `startTask` back on the sidebar provider turned the new test red, then restored.
