---
"tumble-code": patch
---

Fixed: **GLM-5.4 with reasoning off through OpenAI Compatible.** Requests no longer fail when reasoning is turned off for GLM-5.4, which always reasons, also when a local server names it like `zai-org/GLM-5.4-FP8`. Every GLM model that Z.ai lists as always reasoning is now recognised the same way.
