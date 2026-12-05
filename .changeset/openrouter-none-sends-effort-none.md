---
"tumble-code": patch
---

Fixed: **OpenRouter "None" reasoning effort now turns reasoning off.** Picking "None" sends OpenRouter's `effort: "none"`; before, it sent nothing and most models kept reasoning. Until you pick a level, the settings show the model's real default: "None" where OpenRouter keeps reasoning off, otherwise its default level.
