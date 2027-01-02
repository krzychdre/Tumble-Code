---
"tumble-code": patch
---

Fixed: **CLI: Prevent hanging starts, leaked hosts, and missed task history** Print mode now exits cleanly with an error if starting or resuming a task fails, partial CLI activation failures roll back cleanly, `--ephemeral` is rejected alongside resume flags, and custom/CLI storage paths and empty `tasks/` directories are handled properly in session discovery and agent interchange.
