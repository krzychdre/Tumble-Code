---
"tumble-code": patch
---

Fixed: **MiniMax M3 can think, and M3.1 Flash follows the chosen reasoning effort.** MiniMax M3 now has an "Enable reasoning" switch that turns its thinking on, and the effort level picked for M3.1 Flash reaches the model instead of always running at the maximum. Both models also get room for long answers (128K output tokens) and no longer show a temperature setting, which MiniMax ignores.
