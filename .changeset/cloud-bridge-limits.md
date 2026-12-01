---
"tumble-code": patch
---

Fixed: **Self-hosted cloud: steering from the web under load.** A busy server answers the web's commands with "Server busy" instead of failing them as if the task were someone else's, one account's commands are limited to 60 a minute, a running task cannot be deleted by a page that was left open, and one task that does not answer in time no longer stops the others from reaching the web after a reconnect.
