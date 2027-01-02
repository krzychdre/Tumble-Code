---
"tumble-code": patch
---

Fixed: **Hardened auto-memory handling.** Memory reminders escape embedded reminder tags, size limits measure UTF-8 bytes accurately, archive and workspace-ownership writes avoid collisions, and background consolidation preserves lock timestamps while avoiding redundant scans and aborted-signal listener leaks.
