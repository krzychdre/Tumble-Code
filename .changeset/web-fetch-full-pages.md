---
"tumble-code": patch
---

Improved: **Large web pages are read in full.** `web_fetch` no longer cuts a page at 50 KB: a large page is saved as an artifact that the model reads piece by piece, and models with a large context window get bigger pieces at once. This applies to the CLI too.
