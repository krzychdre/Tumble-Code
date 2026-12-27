---
"tumble-code": patch
---

Fixed: **Local model context-overflow recovery** — Context-window-exceeded detection now recognizes llama.cpp (`exceeds the available context size`, `n_ctx`, `n_keep >= n_ctx`), vLLM engine (`maximum model length`), LM Studio, and HTTP 413/422 errors, including errors wrapped by provider handlers, using one shared pattern list across context recovery and error reporting.
