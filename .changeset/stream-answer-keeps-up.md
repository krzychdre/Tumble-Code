---
"tumble-code": patch
---

Fixed: **Fast models stream smoothly.** The answer appears in the chat as fast as the model writes it, even at hundreds of tokens per second; before, the chat redrew itself for every token and fell far behind.
