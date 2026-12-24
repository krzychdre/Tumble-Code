---
"tumble-code": patch
---

Fixed: **Subagents find files that git ignores.** A parallel subagent works in a separate copy of the project without git-ignored files and uncommitted changes. It now knows this, and when a file is missing in its copy, it is told where to read it in your project instead of reporting that the file does not exist.
