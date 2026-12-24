---
"tumble-code": patch
---

Fixed: **A subagent in a read-only mode hands its report back instead of asking to switch modes.** A subtask in Ask (or any mode that cannot edit files) now returns the full text of a report to the task that started it, which saves it. That task also sees which modes cannot edit files or run commands, so work that must save a file goes to a mode that can.
