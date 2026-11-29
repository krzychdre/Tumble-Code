---
"tumble-code": patch
---

Fixed: **Bedrock service tier, reasoning text and Gemini 4 settings.** The Flex and Priority service tiers on Amazon Bedrock now reach the request, so they are served and billed as chosen; Kimi K2 Thinking and MiniMax on Bedrock get their earlier reasoning back instead of a placeholder. Claude's thinking on Anthropic and Vertex is shown again on models that hide it by default, and Gemini 4 models no longer offer a temperature they ignore.
