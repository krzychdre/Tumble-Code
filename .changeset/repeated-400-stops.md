---
"tumble-code": patch
---

Fixed: **A request the provider refuses is no longer repeated for hours.** When a provider answers the same request twice with the same error 400 (for example "invalid PNG" or "model does not support image inputs"), Tumble Code stops retrying and shows you the error with a Retry button. A background task ends with that error instead.
