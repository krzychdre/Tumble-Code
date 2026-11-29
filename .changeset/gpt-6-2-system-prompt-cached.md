---
"tumble-code": patch
---

Fixed: **GPT-6.2 system prompt is cached.** With the OpenAI provider, GPT-6.2 Astra and Sol now read the system prompt from a cacheable place, so it is no longer billed at the full input price on every request. The OpenAI Codex provider sends it the same way the Codex CLI does.
