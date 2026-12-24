---
"tumble-code": patch
---

Fixed: **Subagents respect your project's .rooignore.** A parallel subagent works in a separate copy of the project and could read files in your project that `.rooignore` hides, or its own copy of them when `.rooignore` was not committed. Your project's `.rooignore` now applies to both.
