---
"tumble-code": patch
---

Fixed: **A suggestion can no longer switch to a mode that does not exist.** When a suggested answer names a mode you do not have, in the panel, the CLI or the web, the answer is sent in the current mode. Such a name could make Tumble read rule files from outside the project into the prompt.
