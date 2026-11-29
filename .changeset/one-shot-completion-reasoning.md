---
"tumble-code": patch
---

Fixed: **Background requests follow the profile's reasoning setting.** Memory writes, memory consolidation and prompt enhancement ignored the reasoning effort and thinking settings of the profile with most providers, so a thinking model always thought at its default length. They now use the same settings as the chat.
