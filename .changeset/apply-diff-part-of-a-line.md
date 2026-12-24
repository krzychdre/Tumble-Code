---
"tumble-code": patch
---

Fixed: **Edits inside long lines.** A model can now correct one word or phrase in a long line of text; before, such an edit failed unless the model quoted the whole line. If the quoted text occurs in several places, nothing is changed and the model is told on which lines it is.
