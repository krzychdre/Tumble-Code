---
"tumble-code": patch
---

Fixed: **Code indexing handles very large files and embedder outages.** Files with huge syntax trees (such as generated C bitmap arrays) no longer crash indexing with a stack overflow and fall back to plain chunking on parser errors. When an embedding server fails repeatedly with connection or server errors, the scan stops cleanly instead of retrying every remaining batch.
