---
"tumble-code": patch
---

Fixed: **Mistral: longer answers, reasoning levels and cache pricing.** Mistral Large 4 and the other Mistral models are no longer cut off after 8,192 output tokens, Mistral Small 4, Medium 3.5 and GLM 5.3 offer their reasoning levels, and earlier reasoning is sent back to the model. Cached prompt tokens are now counted at Mistral's cached price, so task costs are no longer overstated.
