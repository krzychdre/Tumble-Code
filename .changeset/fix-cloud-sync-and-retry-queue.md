---
"tumble-code": patch
---

Fixed: **Cloud sync, retry isolation, and task sharing.** The retry queue now isolates persisted requests by signed-in account and enforces retry limits and delay caps on rate-limited responses, organization switches refresh settings even when versions match, bridge reconnects stop stale heartbeats and refresh tokens properly, sharing a task uploads its images even when task sync is disabled, and a failed task sync toggle reverts cleanly.
