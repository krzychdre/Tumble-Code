---
"tumble-code": patch
---

Fixed: **Settings and task history are no longer lost on Windows when another program reads the file.** Windows refuses to replace a file that is open elsewhere, such as the CLI reading its settings, so the save failed. Tumble Code now waits a moment and tries again.
