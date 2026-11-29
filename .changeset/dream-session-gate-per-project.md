---
"tumble-code": patch
---

Fixed: **Memory consolidation waits for activity in its own project.** The daily tidy-up of a project's memory counted tasks from every project, so a project could be tidied right after one task. It now counts only that project's tasks, plus its Claude Code sessions when the memory folder is shared with Claude Code.
