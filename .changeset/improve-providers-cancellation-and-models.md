---
"tumble-code": minor
---

Improved: **Provider cancellation, concurrent request safety, and model catalog consistency.** One-shot completions now honor abort signals (including while waiting for a model request slot) and clean up abort listeners immediately, overlapping requests no longer share mutable abort or stream state across OpenAI-compatible, LM Studio, Responses API, Gemini, and OpenRouter handlers, and model catalogs align Bedrock regions, Vertex unknown-model pricing, OpenRouter endpoint metadata and default reasoning effort, Qwen Code reasoning preservation, OpenAI Pro tool lists, VS Code LM image support, and DeepSeek cached model lookup.
