---
"tumble-code": patch
---

Fixed: **CLI: a prompt on the command line starts a run whose stdin never closes.** A `--print` run that passes its prompt as an argument no longer waits forever when the program starting it hands over a stdin that never reports the end of input. Piped and redirected input is still read to the end and added to the prompt.
