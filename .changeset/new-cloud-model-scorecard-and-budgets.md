---
"tumble-code": minor
---

New: **Cloud model scorecard and spend budgets** — Added per-model cost, token, cache hit, latency, and quality scorecards on `/app/metrics` and `/app/projects/{id}`, backed by durable `UsageRollup` totals. Added personal, project, and organization spend budgets with admin-only org controls, audit logging, soft alert banners, and `GET /api/budgets/summary`.
