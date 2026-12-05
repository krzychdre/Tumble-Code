---
"tumble-code": patch
---

Fixed: **Bedrock models your Region does not serve directly.** Requests to such a model, including the default Claude Opus 5.5 outside London, now go through the cross-Region profile of your Region's geography instead of failing. With cross-Region inference on, each model gets the profile AWS actually offers for your Region, such as the Canada or India profile.
