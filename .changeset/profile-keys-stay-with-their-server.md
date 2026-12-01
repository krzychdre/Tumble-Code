---
"tumble-code": patch
---

Fixed: **Provider profile keys stay with their profile and server.** Renaming a profile no longer deletes its API key. An imported or organization profile keeps the local key only while it uses the same provider and base URL, a value of 0 or off no longer carries over to the next profile, keys typed into the settings file by hand are hidden from telemetry and reports too, two profiles with the same id are reported instead of sharing a key, and a broken settings file is reported by line and column without quoting it.
