---
"tumble-code": patch
---

Fixed: **Reading a big web page no longer freezes Tumble Code.** `web_fetch` converts a 10 MB page in seconds instead of blocking the editor for minutes. With the crawl4ai page reader, a name that resolves to your own network is refused before the request leaves your machine, as with the built-in reader. When a large tool result cannot be saved for later reading, the model gets its beginning and end with a note instead of the whole text.
