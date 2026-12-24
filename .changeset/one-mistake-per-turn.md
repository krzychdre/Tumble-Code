---
"tumble-code": patch
---

Fixed: **One bad turn no longer stops the task.** When several tool calls of one answer fail, they count as one mistake, so the model sees the errors and can correct itself before Tumble asks you for help.
