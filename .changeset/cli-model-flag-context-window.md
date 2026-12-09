---
"tumble-code": patch
---

Fixed: **CLI: context window with --model.** Starting the CLI with `--model` on an OpenAI-compatible server now uses the context window, image support and prices of the profile that runs that model on the same server, instead of the 128K default, so the context gauge and condensing use the real size.
