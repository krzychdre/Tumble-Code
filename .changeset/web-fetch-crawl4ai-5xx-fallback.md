---
"tumble-code": patch
---

Fixed: **web_fetch falls back to direct reading when crawl4ai returns 502, 503, or 504.** When a crawl4ai server fails to render an ordinary HTML page with a 5xx gateway error, Tumble now attempts to fetch the page directly and returns its content when readable.
