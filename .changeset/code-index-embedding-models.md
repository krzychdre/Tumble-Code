---
"tumble-code": minor
---

Improved: **Code index embedding models.** Ollama models are recognized under community names and size or quantization tags (such as `manutic/nomic-embed-code` or `qwen3-embedding:4b-q8_0`), Ollama Qwen3 Embedding and OpenRouter Voyage Code 4 are added, and Bedrock Nova and Cohere models now embed search queries as queries, which improves search without a re-index. The retired Gemini text-embedding-004, the unserved OpenRouter Qwen3 Embedding 0.6B and Bedrock Titan Multimodal Embeddings are no longer offered; if you used one of the last two, pick another model, which rebuilds the index.
