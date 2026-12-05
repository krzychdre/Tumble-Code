---
"tumble-code": patch
---

Fixed: **Gemini keeps each tool call's reasoning signature.** On Gemini and Vertex, every tool call in the conversation goes back to the model with exactly the thought signature it came with, and the signature of the answer text is kept too, so a reply that called several tools at once no longer risks a rejected request or lost reasoning on the next step.
