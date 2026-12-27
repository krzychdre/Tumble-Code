---
"tumble-code": patch
---

Improved: **Local providers (LM Studio & Ollama).** LM Studio now preserves the server's real error message alongside its hint, uses server-reported token usage when streamed (falling back to local counting only when omitted), respects compact-profile output limits and single-tool-call requests, and preserves reasoning fields when configured. Ollama now caps output tokens under compact profiles, supports wire request capture for dataset recording, and limits concurrent model metadata requests during discovery.
