---
"tumble-code": patch
---

Fixed: **Self-hosted cloud: what you type on a task's web page always reaches the task and shows in VS Code and the CLI.** A message sent while the task was working used to vanish; it now waits in the task's queue and is taken at the task's next question, as in the VS Code chat. A message to a task no window has open reopens it in a VS Code window of its folder and continues it, and the CLI now shows replies that were typed elsewhere (also in a resumed task's history and as `[user]` in `-p` output).
