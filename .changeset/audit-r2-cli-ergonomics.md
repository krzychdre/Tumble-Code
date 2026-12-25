---
"tumble-code": minor
---

Improved: **CLI: type-ahead queuing, Readline shortcuts, stdin piping, and profiles listing.** You can now type and queue your next message while the agent works (with a queued preview and two-stage Escape), use standard Readline editing keys in the prompt, pipe stdin into `--print` mode, and run `tumble list profiles` to inspect provider profiles and mode bindings without exposing secrets. AltGr-composed characters such as Polish `ł` now type correctly in the prompt even on terminals that send AltGr with an ESC prefix.
