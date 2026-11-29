---
"tumble-code": patch
---

Fixed: **Azure OpenAI works through its v1 endpoint.** The OpenAI Compatible provider talks to Azure like to any other OpenAI-compatible server, so a base URL such as `https://<resource>.openai.azure.com/openai/v1` now works. The "Use Azure" and "Set Azure API version" options are gone: if your profile, or the OpenAI Compatible embedder of the code index, points at an older Azure address without `/openai/v1`, use the v1 base URL instead.
