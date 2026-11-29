---
"tumble-code": patch
---

Improved: **Claude keeps its reasoning between tool calls.** On Claude models that accept it (Opus 5, Sonnet 5, Fable 5 and the 4.x family) on Anthropic, Vertex AI and Bedrock, each tool step now sends Claude's own earlier reasoning back, so it continues where it left off instead of re-planning.
