---
"tumble-code": patch
---

Improved: **Smaller, safer webview state updates**: State and incremental chat message pushes omit unused `mcpServers` and static/redundant fields, non-chat handlers skip resending `clineMessages`, and task history directory watchers guard against concurrent or post-dispose arming races.
