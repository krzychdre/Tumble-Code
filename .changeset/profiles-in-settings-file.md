---
"tumble-code": minor
---

New: **Provider profiles in one settings file.** Your provider profiles, their API keys and the profile of each mode now live in `~/.roo/settings.json`, readable only by you, where you can also edit them by hand; they move there on the first start. A profile with a mistake is skipped with a warning instead of breaking all of them.
