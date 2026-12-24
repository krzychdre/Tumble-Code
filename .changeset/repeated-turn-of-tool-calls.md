---
"tumble-code": patch
---

Fixed: **Loops of several tool calls are stopped.** When the model makes the same group of tool calls again and again and gets the same results, Tumble now stops it and asks you what to do, as it already did for a single repeated call. A subagent gets a hint first and ends if it goes on.
