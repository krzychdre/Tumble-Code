---
"tumble-code": patch
---

Fixed: **web_fetch no longer takes an error page for a file.** With a crawl4ai server, an .xml or .pdf link that does not exist is now reported as HTTP 404 or 410, also when the site answers with a full error page.
