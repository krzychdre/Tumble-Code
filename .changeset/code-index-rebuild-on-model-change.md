---
"tumble-code": patch
---

Fixed: **Codebase indexing starts over after you switch the embedding model.** Before, switching to a model with the same vector size kept the old vectors and indexed only changed files, so search mixed the results of two models. The index now records which model built it and is rebuilt when another model takes over.
