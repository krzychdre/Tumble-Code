---
"tumble-code": patch
---

Fixed: **Security, dataset isolation, and resource hardening** — Prevents queued or retried LLM exchanges from uploading across account or organization switches, resets delta chains on mid-session org switches, tightens secret redaction (unclosed PEM blocks, double-escaped pairs, non-Bearer `Authorization` schemes, URL userinfo edge cases, redact-before-truncate), cleans up stale Qdrant vectors for emptied files, preserves Ollama/LM Studio connection options and `num_ctx` `maxTokens` caps, avoids O(N) transcript copies and redundant hashing in the CLI, and closes minor resource-cleanup and path-validation gaps.
