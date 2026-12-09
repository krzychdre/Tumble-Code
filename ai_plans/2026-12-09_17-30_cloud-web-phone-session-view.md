# Cloud web: the phone's session view of a task

## Problem

On a phone the task page showed the desktop page squeezed: a timeline, nine filters and four download buttons at the top, a fifth of the screen on settings and two Stop buttons at the bottom, and between them REASONING / API / COMMAND / OUTPUT rows in which the reader's own message got lost. Nothing said what the agent was doing at that moment.

## Design (approved preview in `private_docs/cloud-web-mobile-session/preview/`)

- State band: the state word in its colour, the time since your last message, one Stop (or Resume).
- "Now" line while the task runs: verb, command or file, seconds.
- The conversation as a chat: your messages as bubbles (long pastes folded), answers full width, a delegation as one card, the result as a green card.
- Everything between two messages is one ribbon on one line: a segment per step, as wide as the step took; the model's time hatched, tools solid by kind (command, read, edit, error). The ribbon's length is its total time on a log scale (15 min fill the line). It grows live. Crowded ribbons drop their gaps, then the steps' minimum width. A tap opens the steps sheet: each step with its target, its time and a bar against the longest one.
- Question or approval docked at the bottom with full-width choices; mode, model, context, cost, auto-approve, subtasks, the full view, download and delete behind "⋯".

## Implementation

- `routers/web_tasks.py`: `_phone_view` picks `task_session.html` when the bridge is on and the user agent contains "Mobi" (every phone browser, no tablet or desktop one), unless `?view=full`.
- `task_session.html` carries the full page's control ids, so `live.js` drives it unchanged. `_task_data.html` holds the data islands both pages share. `base.html` gained `body_class` and `topbar` blocks.
- `render.js`: `mountConversation(container, onRow)` reports every row drawn or redrawn; `TumbleExport.download` is exported for the menu's download.
- `session.js` builds the chat and the ribbons from those rows; a one-second tick reads the state word live.js writes and grows the running step, the now line and the clock. Ribbons are painted once per burst of rows (a zero timeout), so the stored history costs one layout.
- `follow.js` follows `#m-feed` when present.
- Kept: the approval buttons keep the VS Code panel's labels (Run / Deny), which `live_checks.html` pins.

## Tests

- `test_web_tasks.py`: which UA and query get the session view; the session view carries every control id live.js needs and loads session.js before render.js.
- `browser/session_checks.html` (31 checks): chat items, step merging and absorption, widths by time, log length, failures, the delegation card dedupe, the fold, the question alone, the steps sheet, download, a redrawn row, the live step, the now line, the clock, a packed ribbon. Mutations (no think merge, output not absorbed, no card dedupe, no packing) turn it red.
- `test_phone_layout.py`: the session view fits 390 px with the long-text seeds; `test_web_a11y_csp.py` runs its page-wide checks on it too.
