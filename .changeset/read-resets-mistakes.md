---
"tumble-code": patch
---

Fixed: **Unrelated mistakes no longer add up across file reads.** After the model reads a file successfully, earlier mistakes no longer count towards stopping the task. Edits that keep failing still do, even when the model reads the file again in between.
