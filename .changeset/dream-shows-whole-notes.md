---
"tumble-code": patch
---

Fixed: **Memory consolidation reads long notes whole.** Notes longer than 3000 characters were cut short before the model saw them, so they could never be merged. The model now sees every note in full.
