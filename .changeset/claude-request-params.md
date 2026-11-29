---
"tumble-code": patch
---

Improved: **Claude thinking and answer length.** On Anthropic, Vertex and Bedrock, Claude Opus 4.6 and Sonnet 4.6 use adaptive thinking with an on/off switch instead of the thinking budget sliders, switching thinking off now really turns it off on Opus 5, Sonnet 5, Sonnet 5.5 and Haiku 5.5, and Opus 5.5, Fable and Mythos, which always think, show only the effort setting. Claude answers may run to 32,000 tokens by default (at most a tenth of the context window, so 20,000 on 200K models) instead of 8,192 or 16,384, so long answers and large file edits are no longer cut short.
