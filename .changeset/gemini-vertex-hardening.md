---
"tumble-code": patch
---

Fixed: **Gemini and Vertex reliability.** Empty tool results now keep their function response, tool call IDs no longer collide across turns, rate-limit delays are read from Gemini's current error format (including fractional seconds), and thinking tokens are recorded for one-shot requests. Vertex AI also reports its own provider name and no longer inherits a custom Gemini base URL, and blocked or malformed empty streams report the finish reason instead of returning nothing.
