---
"tumble-code": patch
---

Improved: **Memory consolidation keeps the history of a changed decision.** When a newer memory contradicts an older one, the tidy-up no longer merges the old statement away: the older memory says what held until which date and points to the newer one (or moves to the archive when nothing in it still holds), and the newer memory records what it replaced. Memories that complete each other are merged, and a merge that would lose facts of either note is refused.
