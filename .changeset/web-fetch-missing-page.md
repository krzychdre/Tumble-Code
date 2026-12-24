---
"tumble-code": patch
---

Fixed: **web_fetch names a missing page.** With a crawl4ai server, an address that does not exist is now reported as HTTP 404 or 410 instead of "Blocked by anti-bot protection", so the model corrects the address. Very short plain text files, which the server refused with the same reason, are now read.
