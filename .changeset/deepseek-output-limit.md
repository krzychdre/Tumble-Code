---
"tumble-code": patch
---

Fixed: **DeepSeek output limit.** DeepSeek requests send the output limit in the field DeepSeek documents, so DeepSeek applies the limit Tumble reserves for the answer instead of its own shorter default.
