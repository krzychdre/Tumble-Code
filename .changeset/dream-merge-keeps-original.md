---
"tumble-code": patch
---

Fixed: **Memory consolidation keeps both originals of a merged note.** When the daily tidy-up merged two memories, the original text of the note it kept was overwritten without a copy; now both originals go to the `.archive` folder, and the memory index shows the merged note's new summary.
