---
"tumble-code": patch
---

Fixed: **Self-hosted cloud: a task's web page catches up by itself after the phone was locked or the connection dropped.** Coming back to the page reconnects at once and fills in the messages it missed, without reloading. A streaming answer now reaches the cloud and the page a few times a second instead of on every token, so VS Code and the CLI do no cloud work per token and the page stays smooth on long answers.
