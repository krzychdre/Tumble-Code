---
"tumble-code": patch
---

Fixed: **Ollama request timeout and one-shot cancellation** — Ollama requests now honor `apiRequestTimeout`, one-shot completions can be cancelled via `cancelRequest()`, trailing slashes in base URLs are normalized, dead `tool_call_end` chunks are removed, and `finish_reason` is emitted from `done_reason`.
