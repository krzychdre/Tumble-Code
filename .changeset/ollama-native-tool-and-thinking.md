---
"tumble-code": patch
---

Improved: **Ollama native tool results and reasoning round-trip** — Tool results are now sent with Ollama's native `role: "tool"` and `tool_name` (keeping images in a following user message), and Ollama profiles now support preserving and trimming reasoning across turns.
