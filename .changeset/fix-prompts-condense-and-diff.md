---
"tumble-code": patch
---

Fixed: **Context compaction, diff editing, and rule loading reliability.** Improved sliding-window truncation and summarization to keep tool call pairs intact, fit oversized histories more reliably, prevent stalled assistant responses after errors, and only record completed summaries. Also hardened rule symlink loading and prompt tag escaping, fixed blank-line and indentation preservation in search-and-replace diffs, and rejected malformed tool payloads and image URLs safely.
