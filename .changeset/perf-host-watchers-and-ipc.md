---
"tumble-code": patch
---

Improved: **Lower extension host and chat panel overhead.** Tumble Code now uses fewer file watchers, avoids cloning full conversation histories on save, caps background buffers and caches, and throttles and routes streaming command output so long sessions and heavy terminal output stay responsive.
