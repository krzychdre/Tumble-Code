---
"tumble-code": patch
---

Fixed: **Providers, MCP, code index, and cloud reliability.** Secret redaction now covers Basic auth headers, refresh/ID tokens, crawl4ai tokens, and Codex OAuth tokens, and settings exports strip the crawl4ai token. Local providers (Ollama, LM Studio), OpenAI Native, OpenAI-compatible o-series models, Bedrock, Codex sign-in, MCP server lifecycle, web fetches, spreadsheet extraction, code indexing, and cloud auth/settings sync now handle errors, cancellation, timeouts, and concurrent updates cleanly.
