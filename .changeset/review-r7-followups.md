---
"tumble-code": patch
---

Fixed: **The panel receives its state again, and a file preview cannot leave the task's folder.** A message-list guard
added in the previous release matched the webview against the wrong window, so VS Code's own updates were discarded and
the panel stayed empty. A file preview opened from a chat message now resolves symlinks, so a link inside the workspace
that points outside it no longer reads the target; a worktree task still previews its own files.
