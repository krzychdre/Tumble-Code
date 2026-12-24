---
"tumble-code": patch
---

Fixed: **Loops that alternate between steps are stopped.** When the model goes back and forth between the same two or three steps and gets the same results every time, Tumble now stops it and asks you what to do. A subagent gets a hint first and ends if it goes on.
