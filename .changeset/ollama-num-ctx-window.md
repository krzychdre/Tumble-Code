---
"tumble-code": patch
---

Fixed: **Ollama context window**: `ollamaNumCtx` now updates the effective context window used by auto-condense and the context indicator, and cached Ollama model metadata is used immediately before the first request.
