---
"tumble-code": patch
---

Fixed: **Reasoning and sampling settings match the provider documentation.** Gemini models start at Google's default thinking level and `gemini-flash-latest` follows Gemini 3 Flash Preview; GLM models before GLM-5.2 get a reasoning on/off switch instead of an effort they ignore; xAI uses the model's own temperature unless you set one, and Moonshot gets its current output limit field.
