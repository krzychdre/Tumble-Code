# Cloud web: a compact header and a folding composer on the phone's session view

**Status:** done on `feat/cloud-web-phone-compact-session`
**Related plans:** `2026-12-09_17-30_cloud-web-phone-session-view.md`
**Touched:** `self-hosted-cloudapi/src/web/templates/task_session.html`, `static/session.css`, `static/session.js`, `tests/browser/session_checks.html`, `tests/test_browser_js.py`, `tests/test_phone_layout.py`

## Symptom

The owner, after using the phone view (#1448) on a real task: with the phone held sideways only a small strip of the chat is visible, the session's name and the activity band take too much room, and the message box is not always needed.

## What was happening

The header was three stacked blocks: the title row (48 px), the state band with Stop (52 px) and the "now" line (about 40 px); the dock with the composer added about 70 px. That is about 210 px. A phone held sideways leaves about 350 px under the browser's bar, so the chat got about 130 px.

## Fix

Agreed after a before/after preview (portrait 390x780, landscape 844x350), then adjusted by the owner: the composer folds in both orientations; the header is a thin title row and a thin "now" row that opens the details; the back button is larger.

- Header: a CSS grid. A 56 px back button spans both rows; row one is the title and "⋯"; row two is the "now" button (dot, state word or, while running, verb + target + seconds, the time since your message, connection trouble) with Stop or Resume. The state's colour moved from a tinted band to the header's 2 px bottom line. About 74 px instead of about 140.
- A tap on the "now" line opens the newest ribbon's steps sheet, or the menu before the first step.
- Composer: `#live-controls` starts `.is-folded`; the compose row is hidden and a round ✎ (`#m-write`) sits in the bottom right corner. ✎ unfolds and focuses the box; it folds again on blur or after a send when the box is empty, so a started message keeps it open. With no question pending the folded dock is a zero-height edge, which keeps follow.js's jump pill in place. A pending question or approval still shows; its answers keep 64 px clear of ✎.
- Sideways (`orientation: landscape` and `max-height: 500px`): the header is one 44 px row (back, title up to 40vw, "now", Stop, "⋯"); the chat is at most 760 px wide; a question sits on the left with its answers on the right.
- `.m-back:hover` keeps its colour: a phone keeps the hover after a tap and app.css's `a:hover` would stick.

## Tests

- `browser/session_checks.html` (35 checks, was 31): the "now" line lists the newest ribbon's steps; ✎ unfolds and focuses; a started message keeps the box open; an empty box folds after sending; the idle and running checks read `#m-doing`. Mutations (the "now" line opening the menu, no fold after send, folding a draft on blur) each turn one check red.
- `test_phone_layout.py`: the session view also fits 844x390; `_lay_out_on_a_phone` takes the frame's height.
- `test_web_tasks.py`, `test_web_a11y_csp.py`, all browser harnesses pass.

## Caveats

- While the task runs, the "now" line replaces the state word and hides the time since your message; on a 390 px phone a long command is cut to its first few words. The full command is in the steps sheet one tap away.
