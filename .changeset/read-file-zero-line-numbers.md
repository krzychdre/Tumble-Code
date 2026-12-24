---
"tumble-code": patch
---

Fixed: **Reading a file no longer fails on zeros.** Some models send 0 for line numbers they do not need. The file is now read from the first line instead of being refused.
