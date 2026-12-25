---
"tumble-code": patch
---

Fixed: **Task stability, edits, and automatic context management.** Tasks now clean up pending prompt timers on abort, keep tool-result pairings accurate during delegation and recovery, keep each task on its own model profile during retries and condensing, and always dismiss the condensing spinner on errors. File edits now preserve Windows line endings, point to the closest matching lines and external modifications when a match fails, validate all patch paths before reading, and large older tool outputs are pruned automatically before condensing starts. Cancelling a task while the tool-repetition question is open now stops the task quietly instead of crashing the process.
