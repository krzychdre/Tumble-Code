---
"tumble-code": patch
---

Fixed: **Shell command scanning and CLI core reliability.** Tightened shell command scanning against ANSI-C/locale quoting inside expansions and dangerous environment variable overrides, prevented non-interactive print runs from hanging on manual approval prompts, and fixed input EOF, loopback callback validation, path root normalization, backoff, profile prototype-key handling, and settings mirror serialization bugs.
