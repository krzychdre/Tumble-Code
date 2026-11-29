---
"tumble-code": patch
---

Fixed: **A provider profile keeps only its own API key.** Saving a profile used to store every key the editor held with it, including other providers' keys and the code index keys, so `~/.roo/settings.json` could carry, for example, your Anthropic key inside an OpenAI-compatible profile. A profile now keeps only its own provider's key, copies already in the file go at the next save, and switching profiles no longer changes the code index keys.
