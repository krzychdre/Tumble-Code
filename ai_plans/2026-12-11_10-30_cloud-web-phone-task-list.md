# Cloud web: the task list on a phone, at the thumb and two lines a task

**Status:** done on `feat/cloud-web-phone-task-list`
**Related plans:** `2026-12-09_23-50_cloud-web-phone-status-capsule.md`
**Touched:** `self-hosted-cloudapi/src/web/templates/tasks_list_phone.html` (new), `_attention_phone.html` (new), `_bottom_nav.html` (new), `_list_parts.html` (new, out of `tasks_list.html`), `base.html`, `task_session.html`, `tasks_list.html`, `static/phonelist.css` (new), `static/phonelist.js` (new), `static/tasklist.js`, `static/app.css`, `src/routers/web_page.py`, `src/routers/web_tasks.py`, `src/web/templating.py`, `src/utils/clientzone.py`, tests

## Symptom

The owner, after the session view's capsule: the list of projects and tasks on a phone needed the same treatment. On a 390 px phone the first screen was about 85% controls (two top bar rows, "Needs your attention" cards, group and scope pickers, New session, search, Filters, Apply, Select, Expand all, Compact, column heads); the first task showed at the bottom edge. A task was a 120-150 px card: a three-line title, folder, CLI and model badges, messages, tokens, cost, an ISO date, a grade pill and a delete button at the right edge. About five tasks fit a screen; every unfinished one had a red edge, so the page read as a wall of red. Project headers showed the internal project key.

## What was happening

The phone got the desktop template (`tasks_list.html`), a column grid squeezed by media queries. Nothing on the page was arranged for a thumb: the sections were tabs at the top, the controls and the per-row delete at the edges.

## Fix

Agreed with the owner over a live preview (real template rendered by the app from seeded data, portrait and landscape, dark and light):

- **A phone list of its own** (`tasks_list_phone.html`, chosen by `is_phone(request)` in `task_list`), like the session view. The desktop list is unchanged. The ids and classes `tasklist.js` binds to are the same, so one script drives both.
- **Top bar:** "Tasks" and the account (a sheet with the theme and Sign out).
- **Now:** the tasks that run or wait on you as compact rows (`_attention_phone.html`); `/app/attention` answers in the phone's markup to a phone, so the live refresh keeps it.
- **Search and one "View" button:** grouping (Project, Day, Model, User), Runs/All, sorting, the filters and "Select tasks to delete" in a bottom sheet; column heads gone.
- **Projects as a short list:** name, runs, cost, last activity ("18 min ago"); a tap opens its tasks. No internal key.
- **A task in two lines, about 64 px:** a state icon with a shape and a colour (green check clean, amber triangle with problems, empty ring unfinished; spinning for running, an amber dot for waiting), title and cost; then the relative time, the model, CLI, and the folder only where it says more than the group's name. Messages and tokens are on the task's page.
- **No delete per row:** select mode from the View sheet, boxes appear, a bar says what goes; Cancel leaves select mode.
- **Subtasks** open with a large "↳ n" button.
- **The sections at the thumb on every phone page** (`_bottom_nav.html` from `base.html`, styles in `app.css`): a bottom bar upright, a rail at the left edge sideways; the top bar's tabs hide where it shows. The session view keeps the bottom edge for its capsule (`bottom_nav` block emptied).
- **"+ New session"** floats above the bar, folds to "+" once the list scrolls (`phonelist.js`), sits on the rail sideways; its form opens in a sheet.
- **Relative time:** `fmt_ago` in `utils/clientzone.py` (reader's zone), the `ago` Jinja filter; the full time stays in the hover.
- `tasklist.js`: rows take the live state word in their `.live-slot` (the title on the desktop, the second line on a phone); only rows with a delete of their own get it disabled.

## Tests

- `test_client_timezone.py`: `fmt_ago` cases, including a stamp that is today in Warsaw and yesterday in UTC.
- `test_web_tasks.py`: phone vs desktop list, the bottom sections on other phone pages and not on the session view, the hooks `tasklist.js` needs; `/app/attention` answers in the asking list's markup with the card, state and word `tasklist.js` copies.
- `test_phone_layout.py`: the phone list fits 390x844 and 844x390 with hostile data (open projects and run trees, a 90-character model id).
- `browser/phonelist_checks.html` (14 checks): sheets (open, focus, Escape, a tap beside, Apply), select mode in and out, subtasks, "+" folding on scroll, rows going live and back with no delete of their own. `tasklist_checks.html` mirrors the `.live-slot` class.
- Mutations, each turned a test red and was restored: Apply not closing the sheet; Cancel not leaving select mode; the missing-delete guard removed (caught after the check was made to cover a second live row); the model's ellipsis removed (caught after the test was given the longest model id).

## Caveats

- Sorting and grouping in the sheet are links (a page load), as on the desktop; the filters apply with "Apply".
- A tablet or desktop browser gets the desktop list at any width; the phone list follows the user agent, like the session view.
