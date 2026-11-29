---
"tumble-code": patch
---

Improved: **web_fetch waits for slow pages.** A page now gets up to 90 seconds to load instead of 10, through the direct reader and through a crawl4ai server alike. Web searches keep their 10 second limit. This applies to the CLI too.
