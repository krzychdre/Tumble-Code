---
"tumble-code": patch
---

Fixed: **OpenRouter reasoning effort follows what OpenRouter reports for each model.** The effort levels, whether reasoning can be turned off and the default effort now come from OpenRouter's model list, so models such as GPT-5.5 Pro and the `~openai/...-latest` aliases offer exactly the levels they accept, and models that always reason no longer offer "None".
