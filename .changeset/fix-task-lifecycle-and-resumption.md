---
"tumble-code": patch
---

Fixed: **Task abort, resumption, and background cleanup.** Aborting a task now runs full task cleanup (flushing pending exchanges, clearing held partial updates, disposing API/condense handlers, and removing listeners), resuming preserves truncation markers and handles empty or malformed message entries safely, and concurrent writes to task history, subagent summaries, and custom modes no longer race or strand queued updates.
