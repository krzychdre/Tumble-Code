---
"tumble-code": minor
---

New: **CLI: Runs on your provider profiles.** The CLI and VS Code share one settings file, `~/.roo/settings.json`: each mode runs its provider profile, `/model` picks the profile of the current mode, and a profile without a key uses the provider's key variable, except an OpenAI-compatible one, which needs its own key because its server can be anyone's. The CLI's own `models` and `modes` settings are gone; `~/.roo/cli-settings.json` moves into the shared file on the first start.
