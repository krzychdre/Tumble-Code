---
"tumble-code": patch
---

Fixed: **Memory consolidation no longer drops index lines of older notes.** In a project with more than 200 memories, the daily tidy-up looked only at the 200 newest and removed the other notes' lines from MEMORY.md, although their files were still there. It now reads every note, so older notes keep their index lines and take part in finding duplicates.
