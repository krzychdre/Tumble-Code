---
"tumble-code": patch
---

Fixed: **CLI: a message sent while the task works keeps `-p` running until the task has answered it.** When the task finished its turn and at once took a message queued meanwhile (typed in the CLI or sent from the cloud web page), print mode exited as if the task were done and the message was lost; the interactive CLI showed the task as finished while it went on.
