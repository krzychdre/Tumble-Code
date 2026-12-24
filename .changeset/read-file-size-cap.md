---
"tumble-code": patch
---

Fixed: **Reading files with very long lines.** One file read now holds at most about 100,000 characters, so two big files no longer fill the context window. Where a long line or a big file is cut, the model gets the exact place to read on, so all of the text can be reached.
