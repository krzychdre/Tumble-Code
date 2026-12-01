---
"tumble-code": patch
---

Fixed: **Claude thinking and output limits.** With thinking turned off, Claude requests no longer resend earlier thinking, and a max output value carried over from another model is capped at the current model's limit instead of failing the request. On OpenAI and ChatGPT subscription profiles with strict tools off, tool schemas are now sent unchanged, as on the other OpenAI-compatible providers.
