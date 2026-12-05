---
"tumble-code": patch
---

Fixed: **Grok keeps its reasoning between steps.** On xAI reasoning models each request now sends Grok's own earlier reasoning back, so it continues its plan across tool calls and turns, and a task's requests go to the same xAI server, which makes prompt cache hits more likely.
