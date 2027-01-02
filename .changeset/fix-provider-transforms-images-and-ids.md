---
"tumble-code": patch
---

Fixed: **Images in tool results and provider switching.** Images returned by tools are now preserved across OpenAI Chat Completions, OpenAI and xAI Responses API, Bedrock Converse, and MiniMax requests, and switching from OpenAI reasoning models to Anthropic no longer fails on standalone encrypted reasoning entries. Mistral tool call IDs are also hashed when needed so long or punctuated IDs with shared prefixes do not collide.
