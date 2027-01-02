---
"tumble-code": patch
---

Fixed: **Skills importing, tool errors, image limits, and settings stability.** Skill imports now safely guard against symlink escapes, symlink cycles, oversized archives, and partial overwrites when updating an installed skill. Non-shell command failures are reported properly instead of as shell integration warnings, nested tool-result images are counted toward per-request image limits, keyless local OpenAI-compatible servers can be saved, regional endpoints and required base-URL providers keep reading their environment API keys, and several settings UI state-sync and history list bugs are resolved.
