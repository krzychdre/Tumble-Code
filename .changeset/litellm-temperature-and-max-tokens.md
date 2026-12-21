---
"tumble-code": patch
---

Fixed: **LiteLLM requests to Claude and OpenAI reasoning models.** LiteLLM requests no longer carry a temperature unless you set one, so Claude Sonnet 5.5 and other models that reject a custom temperature work without `drop_params` on the proxy. The output limit goes out in the form the proxy translates for every model, GPT-6 included.
