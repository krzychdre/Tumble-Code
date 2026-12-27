---
"tumble-code": patch
---

Fixed: **OpenAI-compatible non-streaming reasoning and cache control** — Non-streaming OpenAI-compatible requests now extract `reasoning_content`, `reasoning`, and inline `<think>`/`<thought>` tags, apply prompt cache control breakpoints, and strip trailing slashes when fetching `/models`.
