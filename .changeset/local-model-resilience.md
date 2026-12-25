---
"tumble-code": patch
---

Fixed: **Better recovery with local model servers.** Tumble now learns when a model refuses image inputs with text-only errors, waits at least 10 seconds when a local router returns HTTP 423 (model locked), recovers unescaped control characters in tool call JSON arguments, and gives the model a clear formatting hint before stopping repeated control-character errors.
