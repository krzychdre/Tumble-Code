---
"tumble-code": patch
---

Fixed: **Memory tidy-up never loses notes or index lines.** A memory folder that cannot be read stops the daily tidy-up instead of emptying `MEMORY.md`, index lines that link files outside the memory folder stay, a note saved while the tidy-up runs (in any window or the CLI) is no longer overwritten, a note is only dropped when the note it keeps holds the same facts, and two workspaces whose paths differ only in punctuation get separate memories.
