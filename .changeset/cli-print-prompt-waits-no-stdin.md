---
"tumble-code": patch
---

Fixed: **CLI: a prompt on the command line no longer waits for stdin.** A `--print` run that passes its prompt as an argument starts without waiting for stdin to close, which could keep the run waiting forever under some process runners. Stdin text that arrives at once is still added to the prompt.
