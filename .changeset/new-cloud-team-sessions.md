---
"tumble-code": minor
---

New: **Team cloud sessions and organization admin settings**

Self-hosted cloud now provides team session feeds at `/app?scope=team` and project session lists at `/app/projects/{id}` governed by centralized organization visibility policies (`all`, `list-only`, `admins-and-creator`, `creator`, and `full-lockdown`), `allow_members_view_all_tasks`, and `Project.recall_scope`. Organization admins can manage visibility, message recording, and sharing settings at `/app/organizations/{id}/settings` with role checks, CSRF protection, optimistic version locking, and audit logging while live remote control stays strictly owner-only.
