---
"tumble-code": patch
---

Fixed: **Provider timeouts, streaming, and cache reliability.** Requests across Gemini, Vertex, Mistral, Bedrock, and the Responses API fallback now enforce configured timeouts and report finish reasons and incomplete responses accurately, including parallel tool calls and single-prefix refusals. Provider error handling, parameter validation, model caching per endpoint, usage accounting, and background-model 404 fallback/disposal have also been tightened.
