---
"tumble-code": patch
---

Improved: **CLI: faster startup and lower long-session memory usage.** Graphics dependencies (`@resvg/resvg-js`, `sixel`, and `beautiful-mermaid`) now load lazily on first diagram or image render, and finalized transcripts, cost tracking, inline image caches, and stdout backpressure handling avoid retaining full message bodies or crashing on broken pipes during long sessions.
