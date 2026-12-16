---
"tumble-code": patch
---

Fixed: **Subagents that gave up no longer hang on the web page.** A parallel subagent that stopped after its retries ran out (for example on an image the model rejected) kept showing as running in the cloud task list, and Stop did nothing; it now shows as stopped, and Stop on such a task clears it.
