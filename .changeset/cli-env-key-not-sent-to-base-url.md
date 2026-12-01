---
"tumble-code": patch
---

Fixed: **CLI: A key variable never goes to your own base URL.** A profile that sets a base URL, in the profile or with `--base-url`, no longer takes its key from the provider's environment variable such as `OPENAI_API_KEY`, because that key was issued for the provider's own server. Put the key in the profile instead.
