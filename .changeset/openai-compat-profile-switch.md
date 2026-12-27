---
"tumble-code": patch
---

Fixed: **OpenAI-compatible profile switching and server model detection** — Switching between OpenAI-compatible profiles no longer leaks custom headers or probe status from the previous profile, and server capability detection now fills in an empty Model ID automatically.
