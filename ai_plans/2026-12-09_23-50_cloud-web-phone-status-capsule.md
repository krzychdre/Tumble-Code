# Cloud web: a status capsule at the thumb, ribbons by kind, steps with their content

**Status:** done on `feat/cloud-web-phone-capsule`
**Related plans:** `2026-12-09_20-58_cloud-web-phone-compact-session.md`, `2026-12-09_17-30_cloud-web-phone-session-view.md`
**Touched:** `self-hosted-cloudapi/src/web/templates/task_session.html`, `static/session.css`, `static/session.js`, `static/app.css`, `tests/browser/session_checks.html`, `tests/test_browser_js.py`

## Symptom

The owner, on the phone view after #1453:

- the header looked chaotic: a tall rectangular back button on one side, an oval Stop/Resume on the other;
- Stop and Resume sat in the top right corner, the hardest place to reach with a thumb;
- a pending question showed twice, in the chat and again in the dock, taking half the screen;
- the steps sheet listed only verbs and durations ("Thinking 30s", "Searched src") and said nothing about what happened;
- the ribbons were a rainbow of five hues plus hatching; on a real task with dozens of steps a ribbon became an unreadable mosaic.

## What was happening

- `task_session.html` put the state, the "now" line and Stop/Resume in a two-row header grid beside a 56 px back button; ✎ floated in the bottom right corner over the chat.
- `session.js` drew one segment per step (`paint`), each as wide as it took, then squeezed crowded ribbons (`is-dense`, `is-packed`) down to 1 px segments.
- Steps kept only `kind/done/doing/target` (`stepOf`); command output, reasoning, diffs and search results were dropped although render.js hands every row's content to `onRow`.
- The step hues were borrowed from the token data hues (`--d-in`, `--d-out`, `--d-cache`, `--signal`), so amber also meant "waiting for you" and green also meant "done", against app.css's own rule that data hues encode only token data.

## Fix

Agreed with the owner over several live previews (portrait and landscape, dark and light):

- **Header:** navigation only: back, title, menu, 44 px targets, 52 px high (44 px sideways).
- **Status capsule** (`.m-status` in the dock, at the bottom edge): the state dot and word, or while running what the agent does now (verb, target, time); ✎; and the one fitting action: Stop while running, Resume otherwise, none while a question or approval waits. A tap opens the newest ribbon's steps. When it is the user's turn the capsule lights up amber. The ids live.js drives (`task-state`, `head-stop`, `btn-resume`, `live-status`) are unchanged, only moved.
- **✎ replaces the capsule** with the message box in the same place (`.m-compose`, same shape). A dot on its left (`#m-fold`) shows the state and returns to the capsule keeping the draft; blur with an empty box and sending fold it as before. The owner rejected a second field appearing beside the capsule.
- **Questions and approvals** sit above the capsule. For a question the dock shows only its answers; the question stays in the chat, marked "Question for you" (`.m-question`, styled only while the dock shows a question). A question without suggestions leaves the dock section empty and hidden.
- **Ribbon = composition:** one segment per kind in a fixed order (think, read, edit, cmd, err), each as long as that kind's total time, 9 px, one thickness; label "N steps · time" and "✕ n" for failures. However many steps, at most five segments; the order is in the sheet. The kind running now breathes.
- **Step colours** (`--step-*` in app.css, error stays `--d-error`): think yellow, read sky, edit purple, cmd slate. Chosen by search over a palette with hard constraints: contrast at least 4.5:1 on both backgrounds, no state hue, same hue family in both themes, the owner's exclusions (no pink/magenta, no cyan, no greyscale, no varying thickness). It is the only candidate that stays distinguishable in deuteranopia, protanopia and tritanopia simulations (Machado 2009; worst pair deltaE 21, the previous hues fell to 9). Known cost: in the light theme think yellow is close to the amber of "waiting"; that state is never colour alone (glowing capsule, "Waiting for you", "Question for you").
- **Steps sheet with content:** a thread with a kind icon per step (spark, magnifier, pencil, prompt, cross); heading = verb + target (a search shows "regex in path"); the request's tokens and cost; the reasoning text; a command's line and the last 3 lines of its output, all of it on a tap; diffs coloured by line; search results; the error text. Long content folds with "Show all", shown only when something is hidden; an opened step stays open while a live ribbon redraws every second.
- **Sideways:** thin header, chat and capsule at most 760 px wide, answers side by side, an approval with the command left and Deny/Approve right.

## Tests

- `browser/session_checks.html` (38 checks, was 35): segments per kind in order and their lengths, the "N steps · time" label, the sheet's order by kind, the model step's reasoning and figures, a command's line and tail and full output, a read with no content, a short error shown whole, the question marked, the fold dot keeping the draft, a redrawn failed request joining the failures, the live kind breathing, 201 steps still one segment.
- Mutations, each turned the harness red and were restored: the kind order swapped; `#m-fold` clearing the draft instead of folding; the output's head instead of its tail.
- Full cloudapi suite: 1774 passed, including `test_phone_layout.py` (portrait and landscape, hostile text) and `test_web_tasks.py` (the controls live.js drives).

## Caveats

- Resume is hidden while a question or approval waits; it answered nothing there.
- A file read shows only its path: the stored conversation does not keep the read file's content.
- The full-page task view is unchanged; its timeline and filters keep their own colours.
