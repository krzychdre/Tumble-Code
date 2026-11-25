---
"tumble-code": patch
---

Fixed: **A profile without an API key no longer uses another profile's key.** Switching to a provider profile without its own key used to keep the key of the profile used before, which could send it to a different server.
